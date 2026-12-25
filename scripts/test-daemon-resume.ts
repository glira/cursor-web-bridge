/**
 * Offline test of the daemon resume loop (no daemon, no network).
 * Run: npx tsx scripts/test-daemon-resume.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BRIDGE_PASSWORD ||= "test";
process.env.BRIDGE_SESSION_SECRET ||= "test-secret";
process.env.BRIDGE_DATA_DIR = mkdtempSync(join(tmpdir(), "daemon-resume-"));
process.env.DAEMON_RESUME_MAX = "2";

type Settle = { outcome: number; error?: string; text?: string; holdMs?: number };

function fakeClient(script: Settle[]) {
  let turnSeq = 0;
  const queue: Array<(ev: unknown) => void> = [];
  const pending: unknown[] = [];
  const emit = (ev: unknown) => {
    const w = queue.shift();
    if (w) w(ev);
    else pending.push(ev);
  };
  const sent: string[] = [];
  const interrupts: string[] = [];
  const client = {
    sent,
    interrupts,
    async getDaemonInfo() {
      return { localLoopEnabled: true, apiSchemaRevision: "1" };
    },
    async createSession() {
      return {};
    },
    async deleteSession() {
      return {};
    },
    async hasSession() {
      return { exists: true };
    },
    async pushAgentHostSessionPermissions() {
      return {};
    },
    async sendMessage(req: Record<string, unknown>) {
      const turnId = `t${++turnSeq}`;
      sent.push(String(req.text));
      const step = script.shift() ?? { outcome: 1, text: "ok" };
      setTimeout(() => {
        emit({ event: { case: "turnStarted", value: { turnId } } });
        if (step.text) {
          emit({
            event: {
              case: "interactionUpdate",
              value: { message: { case: "textDelta", value: { text: step.text } } },
            },
          });
        }
        setTimeout(
          () =>
            emit({
              event: {
                case: "turnSettled",
                value: { turnId, outcome: step.outcome, ...(step.error ? { error: { title: step.error } } : {}) },
              },
            }),
          step.holdMs ?? 5,
        );
      }, 5);
      return { turnId };
    },
    async interruptTurn(req: Record<string, unknown>) {
      interrupts.push(String(req.turnId));
      return {};
    },
    attachSession(_req: unknown, opts?: { signal?: AbortSignal }) {
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise<IteratorResult<unknown>>((resolve, reject) => {
                if (opts?.signal?.aborted) return resolve({ done: true, value: undefined });
                opts?.signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
                const ready = pending.shift();
                if (ready) return resolve({ done: false, value: ready });
                queue.push((ev) => resolve({ done: false, value: ev }));
                void reject;
              }),
            return: async () => ({ done: true, value: undefined }),
          };
        },
      };
    },
  };
  return client;
}

function handlers() {
  const events: string[] = [];
  return {
    events,
    h: {
      onText: () => undefined,
      onStatus: () => undefined,
      onActivity: (l: string[]) => l.length && events.push(`activity:${l[0]}`),
      onConnection: (e: { phase: string; attempt: number }) => events.push(`conn:${e.phase}:${e.attempt}`),
      onRunInfo: () => undefined,
      onConsoleChunk: () => undefined,
      onToolEvent: () => undefined,
    },
  };
}

const mod = await import("../src/daemon-agent.ts");
const { runDaemonChatTurn, cancelDaemonTurn, isTransientDaemonError, __setDaemonTestHooks } = mod;
const folder = process.env.BRIDGE_DATA_DIR!;

// 0) classifier
assert.equal(isTransientDaemonError("stream error: stream ID 219; INTERNAL_ERROR; received from peer"), true);
assert.equal(isTransientDaemonError("RetriableError: upstream 502"), true);
assert.equal(isTransientDaemonError("Private inference gateway unreachable: ... read ECONNRESET"), true);
assert.equal(isTransientDaemonError("model not found"), false);
assert.equal(isTransientDaemonError(undefined), false);

// 1) transient error then success -> one resume, text joined
{
  const c = fakeClient([
    { outcome: 3, error: "stream error: stream ID 219; INTERNAL_ERROR; received from peer", text: "parte 1" },
    { outcome: 1, text: "parte 2" },
  ]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [20, 20] });
  const { h, events } = handlers();
  const r = await runDaemonChatTurn({ prompt: "pedido", handlers: h as never, roomId: "r1", folder });
  assert.equal(r.status, "finished");
  assert.equal(r.resumeAttempts, 1);
  assert.equal(r.runIds?.length, 2);
  assert.match(r.finalText ?? "", /parte 1[\s\S]*parte 2/);
  assert.equal(c.sent[0], "pedido");
  assert.match(c.sent[1], /conexão com o modelo caiu/i);
  assert.match(c.sent[1], /Pedido original do usuário:\s+pedido$/);
  assert.ok(events.includes("conn:resume-retry:1") && events.includes("conn:resume-started:1"));
  console.log("ok 1 transient -> resumed");
}

// 2) terminal error -> no resume
{
  const c = fakeClient([{ outcome: 3, error: "model not found" }]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [20] });
  const { h } = handlers();
  const r = await runDaemonChatTurn({ prompt: "x", handlers: h as never, roomId: "r2", folder });
  assert.equal(r.status, "error");
  assert.equal(r.resumeAttempts, 0);
  assert.equal(c.sent.length, 1);
  assert.equal(r.connectionLost, false);
  console.log("ok 2 terminal error not resumed");
}

// 3) all transient -> gives up after max, connectionLost
{
  const err = "stream error: INTERNAL_ERROR";
  const c = fakeClient([
    { outcome: 3, error: err },
    { outcome: 3, error: err },
    { outcome: 3, error: err },
  ]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [10, 10] });
  const { h, events } = handlers();
  const r = await runDaemonChatTurn({ prompt: "x", handlers: h as never, roomId: "r3", folder });
  assert.equal(r.status, "error");
  assert.equal(r.resumeAttempts, 2);
  assert.equal(c.sent.length, 3);
  assert.equal(r.connectionLost, true);
  assert.ok(events.includes("conn:resume-gave-up:2"));
  console.log("ok 3 gave up after 2 resumes");
}

// 4) "Parar" during backoff -> cancelled, no further send
{
  const c = fakeClient([{ outcome: 3, error: "stream error: INTERNAL_ERROR" }]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [5_000] });
  const { h } = handlers();
  const p = runDaemonChatTurn({ prompt: "x", handlers: h as never, roomId: "r4", folder });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await cancelDaemonTurn("r4"), true);
  const r = await p;
  assert.equal(r.status, "cancelled");
  assert.equal(c.sent.length, 1);
  console.log("ok 4 stop during backoff");
}

// 5) "Parar" while running -> interruptTurn with the current turnId
{
  const c = fakeClient([{ outcome: 2, holdMs: 300 }]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [10] });
  const { h } = handlers();
  const p = runDaemonChatTurn({ prompt: "x", handlers: h as never, roomId: "r5", folder });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await cancelDaemonTurn("r5"), true);
  const r = await p;
  assert.equal(r.status, "cancelled");
  assert.deepEqual(c.interrupts, ["t1"]);
  console.log("ok 5 stop while running");
}

console.log("ALL OK");
process.exit(0);
