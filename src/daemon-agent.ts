import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { config } from "./config.js";
import { daemonClient, type DaemonSessionEvent } from "./daemon-client.js";
import { installRoomRules } from "./room-rules.js";
import type { StreamHandlers } from "./types.js";

/**
 * backend=daemon: one agent-host session per room, turns streamed over the
 * daemon's unix socket. Model calls go to the private-inference gateway the
 * daemon reads from private-inference.toml (cliproxy), not to Cursor.
 */

type PersistedSession = { sessionId: string | null };

type RoomTurn = {
  sessionId: string;
  turnId?: string;
  abort: AbortController;
  cancelled: boolean;
};

/** Stable per bridge process; the daemon scopes attach streams by client. */
const clientInstanceId = randomUUID();
const activeTurns = new Map<string, RoomTurn>();

// agent.v1 enum values (from the daemon's descriptors).
const APPROVAL_MODE_UNRESTRICTED = 1;
// No kernel sandbox on these hosts (cursorsandbox preflight fails), same as the SDK bridge.
const SANDBOX_TYPE_INSECURE_NONE = 1;
const OUTCOME_COMPLETED = 1;
const OUTCOME_INTERRUPTED = 2;
const INTERRUPT_BY_USER_STOP = 1;

function sessionFileFor(roomId: string): string {
  const safe = roomId.replace(/[^a-zA-Z0-9_-]/g, "_") || "default";
  return join(config.agentsDir, `${safe}.daemon.json`);
}

async function loadSessionId(roomId: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(sessionFileFor(roomId), "utf8")) as PersistedSession;
    return typeof parsed.sessionId === "string" && parsed.sessionId ? parsed.sessionId : null;
  } catch {
    return null;
  }
}

async function saveSessionId(roomId: string, sessionId: string | null): Promise<void> {
  const path = sessionFileFor(roomId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ sessionId } satisfies PersistedSession, null, 2), "utf8");
}

/** Reuse the room's daemon session (keeps the conversation) or create one. */
async function ensureSession(roomId: string, cwd: string): Promise<string> {
  const client = daemonClient();
  const known = await loadSessionId(roomId);
  if (known) {
    try {
      const has = await client.hasSession({ sessionId: known });
      if (has.exists === true) return known;
    } catch {
      // daemon restarted without that session: create a new one below
    }
  }
  const sessionId = randomUUID();
  await client.createSession({
    sessionId,
    clientInstanceId,
    sessionOptions: { workspacePaths: [cwd] },
  });
  await saveSessionId(roomId, sessionId);
  console.log(`[daemon] room=${roomId} created session ${sessionId}`);
  return sessionId;
}

/** Same policy as the SDK bridge: run tools without asking, no sandbox. */
async function pushPermissions(sessionId: string): Promise<void> {
  await daemonClient().pushAgentHostSessionPermissions({
    sessionId,
    clientInstanceId,
    permissions: {
      approvalMode: APPROVAL_MODE_UNRESTRICTED,
      allow: [],
      deny: [],
      userConfiguredPolicy: { type: SANDBOX_TYPE_INSECURE_NONE, networkAccess: true },
    },
  });
}

type OneofValue = { case?: string; value?: Record<string, unknown> };

/**
 * agent.v1.ToolCall is a oneof: { tool: { case: "shellToolCall", value: { args, result } } }.
 * Each result is itself a oneof ({ result: { case: "success" | "permissionDenied" | ..., value } }).
 */
function unwrapToolCall(toolCall: unknown): { name: string; args: Record<string, unknown>; result?: OneofValue } {
  const tool = (toolCall as { tool?: OneofValue } | undefined)?.tool;
  const name = tool?.case ? tool.case.replace(/ToolCall$/, "") : "tool";
  const body = tool?.value ?? {};
  const args = (body.args as Record<string, unknown> | undefined) ?? {};
  const result = (body.result as { result?: OneofValue } | undefined)?.result;
  return { name, args, result };
}

/** Map a daemon tool call into the bridge's tool event (args/result + shell exit code). */
function toolEventFrom(raw: { callId?: string; toolCall?: unknown }, running: boolean) {
  const { name, args, result } = unwrapToolCall(raw.toolCall);
  const ok = result?.case === "success";
  const status = running ? "running" : ok ? "completed" : "error";
  return {
    name,
    status,
    callId: raw.callId,
    args,
    result: result?.case
      ? { status: ok ? "success" : "error", value: { kind: result.case, ...(result.value ?? {}) } }
      : undefined,
    at: Date.now(),
  };
}

function describe(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? String(value);
    return text.length > 20_000 ? `${text.slice(0, 20_000)}…[truncado]` : text;
  } catch {
    return String(value);
  }
}

export async function runDaemonChatTurn(opts: {
  prompt: string;
  handlers: StreamHandlers;
  roomId: string;
  folder: string;
}): Promise<{
  agentId?: string;
  runId?: string;
  runIds?: string[];
  status: string;
  endReason?: string;
  errorMessage?: string;
  finalText?: string;
  streamedText?: string;
}> {
  const { roomId, handlers: h } = opts;
  if (activeTurns.has(roomId)) throw new Error("A reply is already in progress. Wait for it to finish.");
  await installRoomRules(opts.folder);
  const client = daemonClient();
  const sessionId = await ensureSession(roomId, opts.folder);
  await pushPermissions(sessionId);

  const turn: RoomTurn = { sessionId, abort: new AbortController(), cancelled: false };
  // Registered before sendMessage so "Parar" right after sending still finds it.
  activeTurns.set(roomId, turn);
  h.onStatus(`daemon session=${sessionId} model=${config.daemonModel}`);
  h.onRunInfo?.({ phase: "recebida", agentId: sessionId });

  let text = "";
  let outcome = 0;
  let errorMessage: string | undefined;
  let announced = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => (resolveSettled = resolve));
  // attachSession replays the tail of earlier turns. Only events after our
  // own turnStarted (turnId from sendMessage) belong to this turn.
  let ownTurnId: string | undefined;
  let inOwnTurn = false;
  let resolveSent!: (turnId: string) => void;
  const sentTurnId = new Promise<string>((resolve) => (resolveSent = resolve));

  // Attach before sending so no early event is missed.
  const stream = (async () => {
    try {
      for await (const ev of client.attachSession(
        { sessionId, clientInstanceId },
        { signal: turn.abort.signal },
      ) as AsyncIterable<DaemonSessionEvent>) {
        const kind = ev.event.case;
        const value = ev.event.value as Record<string, unknown> | undefined;
        if (kind === "turnStarted") {
          const id = String(value?.turnId ?? "");
          ownTurnId = ownTurnId ?? (await sentTurnId);
          inOwnTurn = id === ownTurnId;
          if (inOwnTurn && !announced) {
            announced = true;
            h.onRunInfo?.({ phase: "em_execucao", agentId: sessionId, runId: ownTurnId });
          }
          continue;
        }
        if (kind === "turnSettled") {
          const id = String(value?.turnId ?? "");
          ownTurnId = ownTurnId ?? (await sentTurnId);
          if (id !== ownTurnId) continue; // replayed end of an earlier turn
          outcome = Number(value?.outcome ?? 0);
          const err = value?.error as { title?: string; detail?: string } | undefined;
          if (err && (err.title || err.detail)) errorMessage = [err.title, err.detail].filter(Boolean).join(": ");
          else if (outcome !== OUTCOME_COMPLETED && typeof value?.detail === "string") errorMessage = value.detail;
          resolveSettled();
          return;
        }
        if (!inOwnTurn) continue;
        if (kind === "interactionUpdate") {
          const msg = (value?.message ?? {}) as { case?: string; value?: Record<string, unknown> };
          const u = msg.value ?? {};
          switch (msg.case) {
            case "textDelta": {
              const chunk = typeof u.text === "string" ? u.text : "";
              if (chunk && u.isServerNotice !== true) {
                text += chunk;
                h.onText(chunk);
              }
              break;
            }
            case "thinkingDelta":
              h.onActivity?.(["Thinking…"]);
              break;
            case "toolCallStarted": {
              const evt = toolEventFrom(u as { callId?: string; toolCall?: unknown }, true);
              h.onActivity?.([`${evt.name} (running)`]);
              h.onToolEvent?.(evt);
              h.onConsoleChunk?.({ kind: "daemon:tool_call", text: describe(u) });
              break;
            }
            case "toolCallCompleted": {
              const evt = toolEventFrom(u as { callId?: string; toolCall?: unknown }, false);
              h.onActivity?.([`${evt.name} (${evt.status})`]);
              h.onToolEvent?.(evt);
              h.onConsoleChunk?.({ kind: "daemon:tool_call", text: describe(u) });
              break;
            }
            case "turnEnded":
              h.onRunInfo?.({ phase: "finalizando", agentId: sessionId, runId: turn.turnId });
              h.onActivity?.(["Resposta recebida, encerrando…"]);
              h.onConsoleChunk?.({ kind: "daemon:usage", text: describe(u) });
              break;
            default:
              if (msg.case && msg.case !== "heartbeat" && msg.case !== "tokenDelta") {
                h.onConsoleChunk?.({ kind: `daemon:${msg.case}`, text: describe(u) });
              }
          }
          continue;
        }
        if (kind === "turnAwaitingInput") {
          // Unrestricted permissions should never ask; surface it instead of hanging.
          h.onConsoleChunk?.({ kind: "daemon:awaiting_input", text: describe(value) });
        }
      }
    } catch (err) {
      if (!turn.abort.signal.aborted) {
        errorMessage = err instanceof Error ? err.message : String(err);
        console.warn(`[daemon] room=${roomId} attach stream ended:`, errorMessage);
      }
    } finally {
      resolveSettled();
    }
  })();

  try {
    let sent: { turnId: string };
    try {
      sent = await client.sendMessage({
        sessionId,
        clientInstanceId,
        text: opts.prompt,
        modelId: config.daemonModel,
      });
    } catch (err) {
      resolveSent(""); // unblock the stream reader; nothing will match
      throw err;
    }
    turn.turnId = sent.turnId;
    resolveSent(sent.turnId);
    console.log(`[daemon] room=${roomId} turn=${turn.turnId} sent`);
    await settled;
  } finally {
    turn.abort.abort();
    await stream.catch(() => undefined);
    activeTurns.delete(roomId);
    h.onActivity?.([]);
  }

  const status = turn.cancelled || outcome === OUTCOME_INTERRUPTED
    ? "cancelled"
    : outcome === OUTCOME_COMPLETED
      ? "finished"
      : "error";
  return {
    agentId: sessionId,
    runId: turn.turnId,
    runIds: turn.turnId ? [turn.turnId] : [],
    status,
    endReason: status,
    errorMessage: status === "error" ? errorMessage || "turno falhou no daemon" : undefined,
    finalText: text.trim() || undefined,
    streamedText: text,
  };
}

/** "Parar": interrupt the room's running turn. */
export async function cancelDaemonTurn(roomId: string): Promise<boolean> {
  const turn = activeTurns.get(roomId);
  if (!turn) return false;
  turn.cancelled = true;
  try {
    await daemonClient().interruptTurn({
      sessionId: turn.sessionId,
      ...(turn.turnId ? { turnId: turn.turnId } : {}),
      reason: "user stop",
      initiatedBy: INTERRUPT_BY_USER_STOP,
    });
    console.log(`[daemon] room=${roomId} turn=${turn.turnId ?? "-"} interrupt requested`);
    return true;
  } catch (err) {
    console.warn(`[daemon] room=${roomId} interrupt failed:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/** "Nova conversa": forget the room's session so the next turn starts fresh. */
export async function resetDaemonSession(roomId: string): Promise<void> {
  const known = await loadSessionId(roomId);
  if (known) {
    await daemonClient()
      .deleteSession({ sessionId: known })
      .catch((err) => console.warn(`[daemon] room=${roomId} delete session failed:`, err instanceof Error ? err.message : err));
  }
  await saveSessionId(roomId, null);
}
