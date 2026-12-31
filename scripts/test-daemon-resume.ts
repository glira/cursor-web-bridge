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
process.env.DAEMON_MODEL = "primary";
process.env.DAEMON_MODEL_FALLBACKS = "backup1,backup2";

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
  const models: string[] = [];
  const interrupts: string[] = [];
  const client = {
    sent,
    models,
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
      models.push(String(req.modelId));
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
const { runDaemonChatTurn, cancelDaemonTurn, isTransientDaemonError, isRouteLimitedError, __setDaemonTestHooks } = mod;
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

// 6) route classifier
const CUT =
  "NonRetriableError: Private inference response cut off at the output limit twice (model deepseek-flash, cut off at 6000 output tokens, requested none)";
assert.equal(isRouteLimitedError(CUT), true);
assert.equal(isTransientDaemonError(CUT), false);
assert.equal(isRouteLimitedError("insufficient_balance: first_recharge_required"), true);
assert.equal(isRouteLimitedError("This request requires more credits, or fewer max_tokens"), true);
assert.equal(isRouteLimitedError("stream error: INTERNAL_ERROR"), false);
assert.equal(
  isRouteLimitedError("Inference gateway rate limited: ... HTTP 429: RetriableError: All credentials for model cc2/deepseek-flash are cooling down"),
  true,
);
assert.equal(isRouteLimitedError("RetriableError: You've reached your weekly usage limit for your plan"), true);
assert.equal(isTransientDaemonError("RetriableError: You've reached your weekly usage limit for your plan"), false);
assert.equal(isRouteLimitedError("HTTP 402 Payment Required: insufficient credit"), true);
assert.equal(isRouteLimitedError("no credits available on this route"), true);
assert.equal(isRouteLimitedError("auth_unavailable: no auth available (providers=cursor)"), true);
assert.equal(isTransientDaemonError("HTTP 402 Payment Required"), false);
console.log("ok 6 route classifier");

// 7) output cap on primary -> backup1 on the same session, original request carried
{
  const c = fakeClient([{ outcome: 3, error: CUT }, { outcome: 1, text: "feito" }]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [10] });
  const { h } = handlers();
  const r = await runDaemonChatTurn({ prompt: "diagnostico", handlers: h as never, roomId: "r7", folder });
  assert.equal(r.status, "finished");
  assert.deepEqual(c.models, ["primary", "backup1"]);
  assert.match(c.sent[1], /Pedido original do usuário:\s+diagnostico$/);
  assert.equal(r.model, "backup1");
  assert.deepEqual(r.modelsUsed, ["primary", "backup1"]);
  assert.equal(r.resumeAttempts, 0);
  console.log("ok 7 output cap -> fallback route");
}

// 8) no credit on primary and backup1 -> backup2; then all exhausted -> error with routes listed
{
  const c = fakeClient([
    { outcome: 3, error: "insufficient_balance" },
    { outcome: 3, error: "requires more credits" },
    { outcome: 3, error: CUT },
  ]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [10] });
  const { h } = handlers();
  const r = await runDaemonChatTurn({ prompt: "x", handlers: h as never, roomId: "r8", folder });
  assert.equal(r.status, "error");
  assert.deepEqual(c.models, ["primary", "backup1", "backup2"]);
  assert.match(r.errorMessage ?? "", /3 rotas tentadas/);
  console.log("ok 8 all routes exhausted");
}

// 9) transient on fallback route keeps that route for the resume
{
  const c = fakeClient([
    { outcome: 3, error: CUT },
    { outcome: 3, error: "stream error: INTERNAL_ERROR" },
    { outcome: 1, text: "ok" },
  ]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [10] });
  const { h } = handlers();
  const r = await runDaemonChatTurn({ prompt: "x", handlers: h as never, roomId: "r9", folder });
  assert.equal(r.status, "finished");
  assert.deepEqual(c.models, ["primary", "backup1", "backup1"]);
  assert.equal(r.resumeAttempts, 1);
  console.log("ok 9 transient after fallback stays on route");
}

// 10) unknown model (terminal, not route-limited) -> no switch
{
  const c = fakeClient([{ outcome: 3, error: "model not found" }]);
  __setDaemonTestHooks({ client: () => c as never, backoffMs: [10] });
  const { h } = handlers();
  const r = await runDaemonChatTurn({ prompt: "x", handlers: h as never, roomId: "r10", folder });
  assert.equal(r.status, "error");
  assert.deepEqual(c.models, ["primary"]);
  console.log("ok 10 terminal error keeps route");
}

console.log("ALL OK");
process.exit(0);
