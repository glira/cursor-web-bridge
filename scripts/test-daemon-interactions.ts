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

// Shape copied from the real exec approval that parked the savio turn on 01/01/2027 20:03.
const APPROVAL = {
  turnId: "5a9248a9",
  requestId: "host:1",
  interactionId: "5a9248a9:host:6564fae7:1",
  execApproval: {
    toolCallId: "call_00_4cli",
    operation: {
      type: "AGENT_HOST_APPROVAL_OPERATION_TYPE_DELETE",
      delete: { path: "/home/bridge/savio/experiments/agent/__sonda-fato.test.ts" },
    },
    offeredAllowlistEntries: [],
  },
};

function fakeDaemon(initial: unknown[], status = 1) {
  const state = { interactions: initial };
  const subscribers: Array<(ev: unknown) => void> = [];
  const responded: Array<Record<string, unknown>> = [];
  const client = {
    status,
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
      return { status: client.status };
    },
  };
  return { client, responded, subscribers };
}

// 6) approvals: operation kind and card translation (both wire forms)
{
  assert.equal(mod.approvalOperationKind(APPROVAL.execApproval), "delete");
  assert.equal(mod.approvalOperationKind({ operation: { details: { case: "shell", value: { command: "ls" } } } }), "shell");
  assert.equal(interactionToDecision(APPROVAL), null, "AskQuestion translator ignores approvals");
  const card = mod.approvalToDecision(APPROVAL)!;
  assert.equal(card.kind, "approval");
  assert.equal(card.interactionKind, "exec");
  assert.match(card.prompt, /apagar o arquivo: \/home\/bridge\/savio\/experiments\/agent\/__sonda-fato\.test\.ts/);
  assert.deepEqual(card.questions![0]!.options.map((o) => o.id), ["allow", "deny"]);
  const oneofCard = mod.approvalToDecision({ interactionId: "o1", question: { case: "execApproval", value: APPROVAL.execApproval } });
  assert.equal(oneofCard?.interactionKind, "exec");
  console.log("ok 6 approval translate");
}

// 7) auto-approve (default): approved once, never shown, wire shape is execApproval
{
  const { client, responded, subscribers } = fakeDaemon([APPROVAL]);
  __setInteractionTestHooks({ client: () => client as never, reconnectMs: [10] });
  watchRoomInteractions("ra", "sess-a");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(responded.length, 1, "approved exactly once");
  const sent = responded[0] as { sessionId: string; interactionId: string; answer: { case: string; value: { approved: boolean; reason: string; allowlistEntries: string[] } } };
  assert.equal(sent.sessionId, "sess-a");
  assert.equal(sent.interactionId, APPROVAL.interactionId);
  assert.equal(sent.answer.case, "execApproval");
  assert.equal(sent.answer.value.approved, true);
  assert.deepEqual(sent.answer.value.allowlistEntries, []);
  assert.equal(room.getPendingDecision("ra"), null, "no card for an auto-approved action");
  // the same approval still listed in a later state: not answered twice
  subscribers.shift()?.({ event: { case: "state", value: { interactions: [APPROVAL] } } });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(responded.length, 1, "not re-sent");
  unwatchRoomInteractions("ra");
  console.log("ok 7 auto-approve once, no card");
}

// 8) auto-approve fails -> shown as Allow/Deny card; answering it sends execApproval
{
  const { client, responded } = fakeDaemon([APPROVAL], 0);
  __setInteractionTestHooks({ client: () => client as never, reconnectMs: [10] });
  watchRoomInteractions("rf", "sess-f");
  await new Promise((r) => setTimeout(r, 80));
  const card = room.getPendingDecision("rf");
  assert.equal(card?.interactionKind, "exec", "failed auto-approve falls back to the card");
  client.status = 1;
  await respondToDecision("rf", card!, { answers: [{ questionId: "approval", optionIds: ["deny"] }] });
  const denied = responded.at(-1) as { answer: { case: string; value: { approved: boolean } } };
  assert.equal(denied.answer.case, "execApproval");
  assert.equal(denied.answer.value.approved, false);
  await respondToDecision("rf", card!, { answers: [{ questionId: "approval", optionIds: ["allow"] }] });
  assert.equal((responded.at(-1) as typeof denied).answer.value.approved, true);
  await respondToDecision("rf", card!, { skip: true });
  assert.equal((responded.at(-1) as typeof denied).answer.value.approved, false, "skip denies");
  assert.equal(validateAnswers(card!, [{ questionId: "approval", optionIds: ["allow"] }]).ok, true);
  unwatchRoomInteractions("rf");
  console.log("ok 8 failed auto-approve -> card, allow/deny/skip");
}

// 9) already resolved elsewhere is not a failure (no card)
{
  const { client } = fakeDaemon([APPROVAL], 2);
  __setInteractionTestHooks({ client: () => client as never, reconnectMs: [10] });
  watchRoomInteractions("rr2", "sess-r");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(room.getPendingDecision("rr2"), null);
  unwatchRoomInteractions("rr2");
  console.log("ok 9 already resolved -> no card");
}

__stopAllWatches();
console.log("ALL OK");
process.exit(0);
