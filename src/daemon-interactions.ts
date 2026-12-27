import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { config } from "./config.js";
import { daemonClient as defaultDaemonClient, type AgentHostClient } from "./daemon-client.js";
import {
  clearPendingDecision,
  getPendingDecision,
  setCursorWorking,
  setPendingDecision,
} from "./room.js";
import type { DecisionQuestion, PendingDecision } from "./types.js";

/**
 * backend=daemon: the agent's AskQuestion tool parks the turn on a pending
 * "interaction" inside the daemon until a client answers. This module keeps
 * one watchSessionInteractions stream per room (so questions raised in turns
 * the daemon started itself are seen too), shows them as the room's decision
 * card and sends the chosen answers back with RespondToInteraction.
 */

const SKIPPED_REASON = "Questions skipped by user";

type Oneof = { case?: string; value?: unknown };

/** Loose shape of agent.v1 AskQuestionInteractionQuery.args */
type AskArgs = {
  title?: string;
  questions?: Array<{
    id?: string;
    prompt?: string;
    allowMultiple?: boolean;
    options?: Array<{ id?: string; label?: string }>;
  }>;
};

type InteractionQuery = {
  id?: number | bigint;
  /** protobuf-es oneof form */
  query?: Oneof;
  /** flattened form (as printed by toJSON-like dumps) */
  askQuestionInteractionQuery?: { args?: AskArgs; toolCallId?: string };
};

export type InteractionEntry = {
  interactionId?: string;
  turnId?: string;
  /** flattened form */
  interactionQuery?: InteractionQuery;
  /** oneof form: { case: "interactionQuery", value: InteractionQuery } */
  question?: Oneof;
};

type WatchEvent = { event?: { case?: string; value?: { interactions?: InteractionEntry[] } } };

function queryOf(entry: InteractionEntry): InteractionQuery | undefined {
  if (entry.interactionQuery) return entry.interactionQuery;
  if (entry.question?.case === "interactionQuery") return entry.question.value as InteractionQuery;
  return undefined;
}

function askArgsOf(q: InteractionQuery | undefined): AskArgs | undefined {
  if (!q) return undefined;
  if (q.askQuestionInteractionQuery) return q.askQuestionInteractionQuery.args;
  if (q.query?.case === "askQuestionInteractionQuery") return (q.query.value as { args?: AskArgs }).args;
  return undefined;
}

/** AskQuestion entry -> room card. Other interaction kinds are not shown. */
export function interactionToDecision(entry: InteractionEntry): PendingDecision | null {
  const args = askArgsOf(queryOf(entry));
  if (!entry.interactionId || !args?.questions?.length) return null;
  const questions: DecisionQuestion[] = args.questions
    .filter((q) => q.id && Array.isArray(q.options) && q.options.length > 0)
    .map((q) => ({
      id: String(q.id),
      prompt: String(q.prompt ?? ""),
      allowMultiple: q.allowMultiple === true,
      options: (q.options ?? []).filter((o) => o.id).map((o) => ({ id: String(o.id), label: String(o.label ?? o.id) })),
    }));
  if (questions.length === 0) return null;
  return {
    kind: "question",
    interactionId: entry.interactionId,
    title: args.title ? String(args.title) : undefined,
    prompt: questions.length === 1 ? questions[0]!.prompt : args.title ? String(args.title) : "",
    options: questions[0]!.options,
    questions,
  };
}

export type DecisionAnswer = { questionId: string; optionIds: string[]; freeformText?: string };

/** Validates the chosen answers against the card the room is showing. */
export function validateAnswers(
  decision: PendingDecision,
  answers: DecisionAnswer[],
): { ok: true; answers: DecisionAnswer[] } | { ok: false; reason: "unknown" } {
  const questions = decision.questions ?? [];
  if (questions.length === 0 || answers.length !== questions.length) return { ok: false, reason: "unknown" };
  const seen = new Set<string>();
  const clean: DecisionAnswer[] = [];
  for (const a of answers) {
    const q = questions.find((x) => x.id === a.questionId);
    if (!q || seen.has(q.id)) return { ok: false, reason: "unknown" };
    seen.add(q.id);
    const ids = Array.from(new Set(a.optionIds));
    if (ids.length === 0 || !ids.every((id) => q.options.some((o) => o.id === id))) return { ok: false, reason: "unknown" };
    if (!q.allowMultiple && ids.length > 1) return { ok: false, reason: "unknown" };
    clean.push({ questionId: q.id, optionIds: ids });
  }
  return { ok: true, answers: clean };
}

/** Human-readable summary of the choices ("<pergunta>: <opção>"). */
export function summarizeChoice(decision: PendingDecision, answers: DecisionAnswer[]): string {
  const parts = answers.map((a) => {
    const q = decision.questions?.find((x) => x.id === a.questionId);
    return (q?.options ?? [])
      .filter((o) => a.optionIds.includes(o.id))
      .map((o) => o.label)
      .join(", ");
  });
  return parts.filter(Boolean).join(" · ");
}

// agent.v1.AskQuestionResult shapes for the daemon's oneof wire format.
function successResult(answers: DecisionAnswer[]) {
  return {
    result: {
      case: "success",
      value: {
        answers: answers.map((a) => ({
          questionId: a.questionId,
          selectedOptionIds: a.optionIds,
          freeformText: a.freeformText ?? "",
        })),
      },
    },
  };
}
function rejectedResult(reason: string) {
  return { result: { case: "rejected", value: { reason } } };
}

type RoomWatch = {
  roomId: string;
  sessionId: string;
  abort: AbortController;
  /** Last interaction shown (to detect when it disappears). */
  shownInteractionId: string | null;
  queryId: number;
};

const watches = new Map<string, RoomWatch>();
let clientFactory: () => AgentHostClient = defaultDaemonClient;
let reconnectMs = [1_000, 3_000, 8_000, 20_000];
const clientInstanceId = randomUUID();

/** Test hook. */
export function __setInteractionTestHooks(h: { client?: () => AgentHostClient; reconnectMs?: number[] }): void {
  if (h.client) clientFactory = h.client;
  if (h.reconnectMs) reconnectMs = h.reconnectMs;
}
export function __stopAllWatches(): void {
  for (const w of watches.values()) w.abort.abort();
  watches.clear();
}

function applyInteractions(w: RoomWatch, interactions: InteractionEntry[]): void {
  const first = interactions.map((i) => ({ i, d: interactionToDecision(i) })).find((x) => x.d);
  if (first?.d) {
    w.queryId = Number(queryOf(first.i)?.id ?? 0);
    w.shownInteractionId = first.d.interactionId ?? null;
    const current = getPendingDecision(w.roomId);
    if (!current || current.interactionId !== first.d.interactionId) {
      setPendingDecision(w.roomId, first.d);
      setCursorWorking(w.roomId, "decision");
    }
    return;
  }
  // Nothing pending anymore: the question was answered (here or elsewhere).
  if (w.shownInteractionId) {
    w.shownInteractionId = null;
    if (getPendingDecision(w.roomId)?.interactionId) clearPendingDecision(w.roomId);
    setCursorWorking(w.roomId, null);
  }
}

async function runWatch(w: RoomWatch): Promise<void> {
  let attempt = 0;
  while (!w.abort.signal.aborted) {
    try {
      const stream = clientFactory().watchSessionInteractions(
        { sessionId: w.sessionId },
        { signal: w.abort.signal },
      );
      for await (const ev of stream as AsyncIterable<WatchEvent>) {
        attempt = 0;
        const kind = ev.event?.case;
        // WatchAgentHostSessionInteractionsEvent: snapshot (first) then full state updates.
        if (kind === "snapshot" || kind === "state") {
          applyInteractions(w, ev.event?.value?.interactions ?? []);
        }
      }
    } catch (err) {
      if (w.abort.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      // The session no longer exists in the daemon (e.g. it was reset): nothing to watch.
      // ensureSession() starts a new watcher when the room next runs a turn.
      if (/not_found|session not found/i.test(msg)) {
        console.log(`[interactions] room=${w.roomId} session gone, watcher stopped`);
        if (watches.get(w.roomId) === w) watches.delete(w.roomId);
        return;
      }
      console.warn(`[interactions] room=${w.roomId} watch error:`, msg);
    }
    if (w.abort.signal.aborted) return;
    const wait = reconnectMs[Math.min(attempt, reconnectMs.length - 1)] ?? 5_000;
    attempt += 1;
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** Idempotent: one watcher per room, restarted when the room's session changes. */
export function watchRoomInteractions(roomId: string, sessionId: string): void {
  const existing = watches.get(roomId);
  if (existing?.sessionId === sessionId && !existing.abort.signal.aborted) return;
  existing?.abort.abort();
  const w: RoomWatch = { roomId, sessionId, abort: new AbortController(), shownInteractionId: null, queryId: 0 };
  watches.set(roomId, w);
  console.log(`[interactions] room=${roomId} watching session ${sessionId}`);
  void runWatch(w);
}

export function unwatchRoomInteractions(roomId: string): void {
  const w = watches.get(roomId);
  w?.abort.abort();
  watches.delete(roomId);
  if (w?.shownInteractionId) {
    if (getPendingDecision(roomId)?.interactionId) clearPendingDecision(roomId);
    setCursorWorking(roomId, null);
  }
}

/** Boot: resume watching every room that already has a daemon session. */
export async function watchKnownRooms(): Promise<void> {
  let files: string[] = [];
  try {
    files = await readdir(config.agentsDir);
  } catch {
    return;
  }
  for (const f of files) {
    const m = /^(.+)\.daemon\.json$/.exec(f);
    if (!m) continue;
    try {
      const parsed = JSON.parse(await readFile(`${config.agentsDir}/${f}`, "utf8")) as { sessionId?: string | null };
      if (parsed.sessionId) watchRoomInteractions(m[1]!, parsed.sessionId);
    } catch {
      // unreadable session file: the room will be watched when it next runs a turn
    }
  }
}

/** Sends the answers (or a skip) back to the daemon for the room's pending question. */
export async function respondToDecision(
  roomId: string,
  decision: PendingDecision,
  reply: { answers: DecisionAnswer[] } | { skip: true },
): Promise<void> {
  const w = watches.get(roomId);
  const sessionId = w?.sessionId;
  if (!sessionId || !decision.interactionId) throw new Error("daemon_interaction_missing");
  const result = "skip" in reply ? rejectedResult(SKIPPED_REASON) : successResult(reply.answers);
  const res = await clientFactory().respondToInteraction({
    sessionId,
    interactionId: decision.interactionId,
    answer: {
      case: "interactionResponse",
      value: { id: w.queryId, result: { case: "askQuestionInteractionResponse", value: { result } } },
    },
  });
  // AgentHostInteractionResponseStatus: 1 ACCEPTED, 2 ALREADY_RESOLVED, 3 NOT_FOUND.
  if (res?.status === 2) throw new Error("daemon_interaction_already_resolved");
  if (res?.status === 3) throw new Error("daemon_interaction_not_found");
  if (res?.status !== 1) throw new Error(`daemon_interaction_status_${String(res?.status)}`);
}
