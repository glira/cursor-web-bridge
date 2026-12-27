/**
 * Offline test of the AskQuestion card pipeline (no daemon, no network).
 * Run: npx tsx scripts/test-daemon-interactions.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BRIDGE_PASSWORD ||= "t";
process.env.BRIDGE_SESSION_SECRET ||= "t";
process.env.BRIDGE_BACKEND = "daemon";
process.env.BRIDGE_DATA_DIR = mkdtempSync(join(tmpdir(), "daemon-int-"));

const mod = await import("../src/daemon-interactions.ts");
const room = await import("../src/room.ts");
const {
  interactionToDecision,
  validateAnswers,
  summarizeChoice,
  watchRoomInteractions,
  unwatchRoomInteractions,
  respondToDecision,
  __setInteractionTestHooks,
  __stopAllWatches,
} = mod;

// Shape copied from the real pending interaction of the savio session (WatchSessionInteractions snapshot).
const REAL = {
  interactionId: "d9e2a8c9:a06aeb58:0",
  turnId: "d9e2a8c9",
  interactionQuery: {
    id: 0,
    askQuestionInteractionQuery: {
      args: {
        title: "Limpeza dos artefatos do experimento",
        questions: [
          {
            id: "worktrees",
            prompt: "Os worktrees ainda estão registrados. O que faço?",
            options: [
              { id: "keep", label: "Deixar como está (Recomendado)" },
              { id: "remove", label: "Remover os dois worktrees e o /tmp/h" },
              { id: "remove_wt_only", label: "Remover só os worktrees" },
            ],
            allowMultiple: false,
          },
        ],
        runAsync: false,
      },
      toolCallId: "call_00_x",
    },
  },
};

// 1) translate the real entry (flattened form) and the protobuf oneof form
{
  const d = interactionToDecision(REAL)!;
  assert.equal(d.kind, "question");
  assert.equal(d.interactionId, REAL.interactionId);
  assert.equal(d.questions!.length, 1);
  assert.equal(d.options.length, 3);
  assert.equal(d.prompt, "Os worktrees ainda estão registrados. O que faço?");
  const oneof = interactionToDecision({
    interactionId: "i2",
    question: { case: "interactionQuery", value: { id: 5, query: { case: "askQuestionInteractionQuery", value: REAL.interactionQuery.askQuestionInteractionQuery } } },
  });
  assert.equal(oneof?.questions?.[0]?.id, "worktrees");
  assert.equal(interactionToDecision({ interactionId: "x", question: { case: "execApproval", value: {} } }), null);
  console.log("ok 1 translate");
}

// 2) validation
{
  const d = interactionToDecision(REAL)!;
  assert.equal(validateAnswers(d, [{ questionId: "worktrees", optionIds: ["keep"] }]).ok, true);
  assert.equal(validateAnswers(d, [{ questionId: "worktrees", optionIds: ["nope"] }]).ok, false);
  assert.equal(validateAnswers(d, [{ questionId: "other", optionIds: ["keep"] }]).ok, false);
  assert.equal(validateAnswers(d, [{ questionId: "worktrees", optionIds: ["keep", "remove"] }]).ok, false);
  assert.equal(validateAnswers(d, []).ok, false);
  const multi = { ...d, questions: [{ ...d.questions![0]!, allowMultiple: true }] };
  assert.equal(validateAnswers(multi, [{ questionId: "worktrees", optionIds: ["keep", "remove"] }]).ok, true);
  assert.equal(summarizeChoice(d, [{ questionId: "worktrees", optionIds: ["keep"] }]), "Deixar como está (Recomendado)");
  console.log("ok 2 validation");
}

// 3) watcher: snapshot shows the card; state without it clears; respond sends the right wire shape
{
  const state: { interactions: unknown[] } = { interactions: [REAL] };
  const subscribers: Array<(ev: unknown) => void> = [];
  const responded: Array<Record<string, unknown>> = [];
  let respondStatus = 1;
  const fake = {
    watchSessionInteractions(_req: unknown, opts?: { signal?: AbortSignal }) {
      return {
        [Symbol.asyncIterator]() {
          let first = true;
          return {
            next: () =>
              new Promise<IteratorResult<unknown>>((resolve) => {
                if (opts?.signal?.aborted) return resolve({ done: true, value: undefined });
                opts?.signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
                if (first) {
                  first = false;
                  return resolve({ done: false, value: { event: { case: "snapshot", value: { interactions: state.interactions } } } });
                }
                subscribers.push((ev) => resolve({ done: false, value: ev }));
              }),
            return: async () => ({ done: true, value: undefined }),
          };
        },
      };
    },
    async respondToInteraction(req: Record<string, unknown>) {
      responded.push(req);
      return { status: respondStatus };
    },
  };
  __setInteractionTestHooks({ client: () => fake as never, reconnectMs: [10, 10] });

  const events: string[] = [];
  watchRoomInteractions("rr", "sess-1");
  await new Promise((r) => setTimeout(r, 60));
  const pending = room.getPendingDecision("rr");
  assert.equal(pending?.interactionId, REAL.interactionId);
  events.push("shown");

  // answer -> wire shape
  await respondToDecision("rr", pending!, { answers: [{ questionId: "worktrees", optionIds: ["keep"] }] });
  const sent = responded[0] as { sessionId: string; interactionId: string; answer: { case: string; value: { id: number; result: { case: string; value: { result: { result: { case: string; value: { answers: Array<Record<string, unknown>> } } } } } } } };
  assert.equal(sent.sessionId, "sess-1");
  assert.equal(sent.interactionId, REAL.interactionId);
  assert.equal(sent.answer.case, "interactionResponse");
  assert.equal(sent.answer.value.id, 0);
  assert.equal(sent.answer.value.result.case, "askQuestionInteractionResponse");
  const askRes = sent.answer.value.result.value.result.result;
  assert.equal(askRes.case, "success");
  assert.deepEqual(askRes.value.answers, [{ questionId: "worktrees", selectedOptionIds: ["keep"], freeformText: "" }]);
  console.log("ok 3a answer wire shape");

  // skip -> rejected
  await respondToDecision("rr", pending!, { skip: true });
  const skipRes = (responded[1] as typeof sent).answer.value.result.value.result.result as unknown as { case: string; value: { reason: string } };
  assert.equal(skipRes.case, "rejected");
  assert.equal(skipRes.value.reason, "Questions skipped by user");
  console.log("ok 3b skip -> rejected");

  // already resolved / not found are surfaced
  respondStatus = 2;
  await assert.rejects(respondToDecision("rr", pending!, { skip: true }), /already_resolved/);
  respondStatus = 3;
  await assert.rejects(respondToDecision("rr", pending!, { skip: true }), /not_found/);
  respondStatus = 1;
  console.log("ok 3c status handling");

  // state update with nothing pending clears the card
  subscribers.shift()?.({ event: { case: "state", value: { interactions: [] } } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(room.getPendingDecision("rr"), null);
  console.log("ok 3d resolved elsewhere clears card");

  // a new question later shows again
  subscribers.shift()?.({ event: { case: "state", value: { interactions: [{ ...REAL, interactionId: "second" }] } } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(room.getPendingDecision("rr")?.interactionId, "second");
  console.log("ok 3e new question shows");

  unwatchRoomInteractions("rr");
  assert.equal(room.getPendingDecision("rr"), null);
  void events;
}

// 4) watcher reconnects after the stream errors
{
  let calls = 0;
  const fake = {
    watchSessionInteractions() {
      calls += 1;
      const n = calls;
      return {
        [Symbol.asyncIterator]() {
          let done = false;
          return {
            next: async () => {
              if (n === 1) throw new Error("socket closed");
              if (!done) {
                done = true;
                return { done: false, value: { event: { case: "snapshot", value: { interactions: [REAL] } } } };
              }
              return new Promise<IteratorResult<unknown>>(() => undefined);
            },
            return: async () => ({ done: true, value: undefined }),
          };
        },
      };
    },
    async respondToInteraction() {
      return { status: 1 };
    },
  };
  __setInteractionTestHooks({ client: () => fake as never, reconnectMs: [10] });
  watchRoomInteractions("rc", "sess-2");
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(calls >= 2, `expected reconnect, calls=${calls}`);
  assert.equal(room.getPendingDecision("rc")?.interactionId, REAL.interactionId);
  unwatchRoomInteractions("rc");
  console.log("ok 4 reconnect after error");
}

// 5) claim without optionId (daemon cards) and double-click protection
{
  const d = interactionToDecision(REAL)!;
  room.setPendingDecision("rclaim", d);
  assert.equal(room.claimDecision("rclaim").ok, true);
  const again = room.claimDecision("rclaim");
  assert.equal(again.ok, false);
  room.releaseDecisionClaim("rclaim");
  assert.equal(room.claimDecision("rclaim").ok, true);
  room.clearPendingDecision("rclaim");
  assert.equal(room.claimDecision("rclaim").ok, false);
  console.log("ok 5 claim");
}

__stopAllWatches();
console.log("ALL OK");
process.exit(0);
