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

/** Loose shape of agent-host AgentHostApprovalRequest (exec approval). */
type ExecApproval = {
  toolCallId?: string;
  operation?: {
    /** flattened dumps use the enum name; protobuf-es uses the number */
    type?: string | number;
    write?: { path?: string };
    read?: { path?: string };
    shell?: { command?: string };
    delete?: { path?: string };
    mcp?: { toolName?: string; serverName?: string; name?: string };
    details?: Oneof;
  };
  offeredAllowlistEntries?: string[];
};

export type InteractionEntry = {
  interactionId?: string;
  turnId?: string;
  /** flattened form */
  interactionQuery?: InteractionQuery;
  execApproval?: ExecApproval;
  /** oneof form: { case: "interactionQuery" | "execApproval", value } */
  question?: Oneof;
};

function execApprovalOf(entry: InteractionEntry): ExecApproval | undefined {
  if (entry.execApproval) return entry.execApproval;
  if (entry.question?.case === "execApproval") return entry.question.value as ExecApproval;
  return undefined;
}

const OPERATION_LABELS: Record<string, string> = {
  write: "editar o arquivo",
  read: "ler o arquivo",
  shell: "rodar o comando",
  delete: "apagar o arquivo",
  mcp: "usar a ferramenta MCP",
};

/** Operation kind of an exec approval ("shell", "delete", …), in either wire form. */
export function approvalOperationKind(approval: ExecApproval | undefined): string {
  const op = approval?.operation;
  if (!op) return "unknown";
  const viaOneof = op.details?.case;
  if (viaOneof) return String(viaOneof);
  for (const k of ["write", "read", "shell", "delete", "mcp"] as const) if (op[k]) return k;
  const t = String(op.type ?? "");
  const m = /OPERATION_TYPE_([A-Z]+)/.exec(t);
  return m ? m[1]!.toLowerCase() : "unknown";
}

/** What the approval is about, for the card ("rm …", path, MCP tool). */
function approvalTarget(approval: ExecApproval | undefined): string {
  const op = approval?.operation;
  if (!op) return "";
  const d = (op.details?.value ?? op[approvalOperationKind(approval) as "write"] ?? {}) as Record<string, unknown>;
  const v = d.command ?? d.path ?? d.toolName ?? d.name ?? "";
  return String(v);
}

/** Exec approval -> card with one Allow/Deny question (used only when auto-approve is off or fails). */
export function approvalToDecision(entry: InteractionEntry): PendingDecision | null {
  const approval = execApprovalOf(entry);
  if (!entry.interactionId || !approval) return null;
  const kind = approvalOperationKind(approval);
  const target = approvalTarget(approval);
  const prompt = `O agente pediu permissão para ${OPERATION_LABELS[kind] ?? "executar uma ação"}${target ? `: ${target}` : ""}`;
  const question: DecisionQuestion = {
    id: "approval",
    prompt,
    allowMultiple: false,
    options: [
      { id: "allow", label: "Permitir" },
      { id: "deny", label: "Negar" },
    ],
  };
  return {
    kind: "approval",
    interactionId: entry.interactionId,
    interactionKind: "exec",
    title: "Permissão do agente",
    prompt,
    options: question.options,
    questions: [question],
  };
}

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
    interactionKind: "ask",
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

/** RespondToAgentHostInteraction answer for an exec approval (AgentHostApprovalResult). */
function execApprovalAnswer(approved: boolean, reason: string) {
  return { case: "execApproval", value: { approved, reason, allowlistEntries: [] as string[] } };
}

/** Outcome of the daemon's RespondToInteraction (1 ACCEPTED, 2 ALREADY_RESOLVED, 3 NOT_FOUND). */
function checkRespondStatus(res: { status?: number } | undefined): void {
  if (res?.status === 2) throw new Error("daemon_interaction_already_resolved");
  if (res?.status === 3) throw new Error("daemon_interaction_not_found");
  if (res?.status !== 1) throw new Error(`daemon_interaction_status_${String(res?.status)}`);
}

type RoomWatch = {
  roomId: string;
  sessionId: string;
  abort: AbortController;
  /** Last interaction shown (to detect when it disappears). */
  shownInteractionId: string | null;
  queryId: number;
  /** Exec approvals already auto-answered (or in flight), so each is sent once. */
  autoAnswered: Set<string>;
  /** Exec approvals whose auto-answer failed: shown as a card instead. */
  autoFailed: Set<string>;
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

/**
 * Room policy is "run tools without asking" (pushPermissions sends
 * UNRESTRICTED), yet the daemon still parks some operations (deletes, MCP)
 * on an exec approval nobody can see. Approve it right away, once per
 * interaction. On failure the approval is shown as a card instead.
 */
function autoApprove(w: RoomWatch, entry: InteractionEntry): void {
  const id = entry.interactionId!;
  if (w.autoAnswered.has(id)) return;
  w.autoAnswered.add(id);
  const kind = approvalOperationKind(execApprovalOf(entry));
  const target = approvalTarget(execApprovalOf(entry));
  void clientFactory()
    .respondToInteraction({
      sessionId: w.sessionId,
      interactionId: id,
      answer: execApprovalAnswer(true, "Aprovado automaticamente pela política da sala"),
    })
    .then((res: { status?: number } | undefined) => {
      checkRespondStatus(res);
      console.log(`[interactions] room=${w.roomId} auto-approved ${kind}${target ? ` ${target}` : ""} interaction=${id}`);
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (/already_resolved|not_found/.test(msg)) return; // answered elsewhere or gone
      console.warn(`[interactions] room=${w.roomId} auto-approve failed (${msg}); showing card`);
      w.autoFailed.add(id);
      const d = approvalToDecision(entry);
      if (d && !getPendingDecision(w.roomId)) {
        w.shownInteractionId = id;
        w.queryId = 0;
        setPendingDecision(w.roomId, d);
        setCursorWorking(w.roomId, "decision");
      }
    });
}

function applyInteractions(w: RoomWatch, interactions: InteractionEntry[]): void {
  // Exec approvals first: auto-approve under the room policy (or show when that is off/failed).
  for (const entry of interactions) {
    if (!entry.interactionId || !execApprovalOf(entry)) continue;
    if (config.daemonAutoApprove && !w.autoFailed.has(entry.interactionId)) autoApprove(w, entry);
  }
  const visible = (i: InteractionEntry): PendingDecision | null => {
    const ask = interactionToDecision(i);
    if (ask) return ask;
    if (!i.interactionId || !execApprovalOf(i)) return null;
    if (config.daemonAutoApprove && !w.autoFailed.has(i.interactionId)) return null;
    return approvalToDecision(i);
  };
  const first = interactions.map((i) => ({ i, d: visible(i) })).find((x) => x.d);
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
  const w: RoomWatch = {
    roomId,
    sessionId,
    abort: new AbortController(),
    shownInteractionId: null,
    queryId: 0,
    autoAnswered: new Set(),
    autoFailed: new Set(),
  };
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
  if (decision.interactionKind === "exec") {
    // Approval card: "Permitir" approves; "Negar" and "Pular" deny.
    const approved = !("skip" in reply) && reply.answers.some((a) => a.optionIds.includes("allow"));
    const res = await clientFactory().respondToInteraction({
      sessionId,
      interactionId: decision.interactionId,
      answer: execApprovalAnswer(approved, approved ? "Permitido na sala" : "Negado na sala"),
    });
    checkRespondStatus(res);
    return;
  }
  const result = "skip" in reply ? rejectedResult(SKIPPED_REASON) : successResult(reply.answers);
  const res = await clientFactory().respondToInteraction({
    sessionId,
    interactionId: decision.interactionId,
    answer: {
      case: "interactionResponse",
      value: { id: w.queryId, result: { case: "askQuestionInteractionResponse", value: { result } } },
    },
  });
  checkRespondStatus(res);
}
