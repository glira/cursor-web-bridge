import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { config } from "./config.js";
import { daemonClient as defaultDaemonClient, type AgentHostClient, type DaemonSessionEvent } from "./daemon-client.js";
import { unwatchRoomInteractions, watchRoomInteractions } from "./daemon-interactions.js";
import { maskModelText } from "./model-mask.js";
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
  /** Wakes a pending resume backoff when "Parar" is pressed. */
  wake?: () => void;
};

/** Stable per bridge process; the daemon scopes attach streams by client. */
const clientInstanceId = randomUUID();
const activeTurns = new Map<string, RoomTurn>();

// Injectable for tests; production uses the shared socket client.
let clientFactory: () => AgentHostClient = defaultDaemonClient;
// Bridge-level resume waits (the daemon's own retries are fast and short).
let backoffMs: number[] = [5_000, 15_000, 30_000, 45_000, 60_000];
function daemonClient(): AgentHostClient {
  return clientFactory();
}
/** Test hook: swap the daemon client and resume backoff. */
export function __setDaemonTestHooks(hooks: { client?: () => AgentHostClient; backoffMs?: number[] }): void {
  if (hooks.client) clientFactory = hooks.client;
  if (hooks.backoffMs) backoffMs = hooks.backoffMs;
}

/**
 * Model/gateway failures worth resuming: the daemon gave up on a dropped
 * stream, an overloaded or rate-limited gateway, or a lost socket. User stops
 * and terminal errors (bad request, auth, unknown model) are not matched.
 */
const TRANSIENT_RE =
  /stream error|INTERNAL_ERROR|gateway unreachable|other side closed|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|(?<!Non)RetriableError|ETIMEDOUT|fetch failed|terminated|network|\b50[0234]\b|overloaded|rate.?limit|\b429\b|attach stream ended/i;
export function isTransientDaemonError(message: string | undefined): boolean {
  return Boolean(message && !isRouteLimitedError(message) && TRANSIENT_RE.test(message));
}

/**
 * The route itself cannot serve this turn: it caps output below what the
 * model needs, or the upstream account has no credit. Retrying the same
 * route cannot help; the next route in DAEMON_MODEL_FALLBACKS might.
 */
const ROUTE_LIMITED_RE =
  /output limit|OutputTokensLimitExceeded|max output tokens|insufficient_balance|insufficient credits?|no credits?|payment required|\b402\b|requires more credits|first_recharge_required|can only afford|quota|billing|usage limit|All credentials for model|model_cooldown|credentials? (are|is) (exhausted|cooling|unavailable)|auth_unavailable|no auth available/i;
export function isRouteLimitedError(message: string | undefined): boolean {
  return Boolean(message && ROUTE_LIMITED_RE.test(message));
}

const RESUME_PROMPT =
  "A conexão com o modelo caiu no meio da sua resposta ao pedido abaixo. Continue de onde parou: " +
  "se já houver resultados de ferramentas desse pedido nesta conversa, aproveite-os e não repita " +
  "comandos já executados; senão, faça o pedido normalmente. Entregue a resposta final completa.";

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
      if (has.exists === true) {
        watchRoomInteractions(roomId, known);
        return known;
      }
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
  watchRoomInteractions(roomId, sessionId);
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

type AttemptResult = {
  outcome: number;
  errorMessage?: string;
  text: string;
  turnId?: string;
};

/**
 * One sendMessage on the room's session, streamed until its turnSettled.
 * The turn object stays in activeTurns across attempts (owned by the caller).
 */
async function runDaemonAttempt(params: {
  turn: RoomTurn;
  roomId: string;
  prompt: string;
  modelId: string;
  handlers: StreamHandlers;
  announce: boolean;
}): Promise<AttemptResult> {
  const { turn, roomId, handlers: h } = params;
  const client = daemonClient();
  const sessionId = turn.sessionId;
  turn.abort = new AbortController();
  turn.turnId = undefined;

  let text = "";
  let outcome = 0;
  let errorMessage: string | undefined;
  let announced = !params.announce;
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
          // The room's interaction watcher (daemon-interactions.ts) shows it as a
          // decision card; here it is only recorded in the console timeline.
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
        text: params.prompt,
        modelId: params.modelId,
        // Layer 1: the daemon's own retry policy (off unless the turn asks).
        turnOptions: { enableAgentRetries: true, maxRetries: config.daemonModelRetries },
      });
    } catch (err) {
      resolveSent(""); // unblock the stream reader; nothing will match
      turn.abort.abort();
      await stream.catch(() => undefined);
      // A send that fails on the socket is resumable like a dropped stream.
      return { outcome: 0, errorMessage: err instanceof Error ? err.message : String(err), text };
    }
    turn.turnId = sent.turnId;
    resolveSent(sent.turnId);
    console.log(`[daemon] room=${roomId} turn=${turn.turnId} sent`);
    // "Parar" pressed before the turnId existed: interrupt it now.
    if (turn.cancelled) void interruptCurrent(roomId, turn);
    await settled;
  } finally {
    turn.abort.abort();
    await stream.catch(() => undefined);
  }
  return { outcome, errorMessage, text, turnId: turn.turnId };
}

/** Sleep that "Parar" can cut short. */
function waitOrStop(turn: RoomTurn, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      turn.wake = undefined;
      resolve();
    }
    turn.wake = done;
  });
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
  resumed?: boolean;
  resumeAttempts?: number;
  connectionLost?: boolean;
  /** Model key that produced the final attempt, and every route tried. */
  model?: string;
  modelsUsed?: string[];
  status: string;
  endReason?: string;
  errorMessage?: string;
  finalText?: string;
  streamedText?: string;
}> {
  const { roomId, handlers: h } = opts;
  if (activeTurns.has(roomId)) throw new Error("A reply is already in progress. Wait for it to finish.");
  // Registered before any await so "Parar" during setup still finds the turn.
  const turn: RoomTurn = { sessionId: "", abort: new AbortController(), cancelled: false };
  activeTurns.set(roomId, turn);

  const maxResumes = config.daemonResumeMax;
  const turnIds: string[] = [];
  let text = "";
  let resumeAttempts = 0;
  let last: AttemptResult = { outcome: 0, text: "" };
  let prompt = opts.prompt;
  // Route order: configured model first, then the fallbacks (no duplicates).
  const routes = [config.daemonModel, ...config.daemonModelFallbacks.filter((m) => m !== config.daemonModel)];
  let routeIndex = 0;
  const modelsUsed: string[] = [];
  let attemptNo = 0;

  try {
    await installRoomRules(opts.folder);
    turn.sessionId = await ensureSession(roomId, opts.folder);
    await pushPermissions(turn.sessionId);
    h.onStatus(`daemon session=${turn.sessionId} model=${config.publicModelName}`);
    h.onRunInfo?.({ phase: "recebida", agentId: turn.sessionId });

    for (;;) {
      if (turn.cancelled) break;
      const modelId = routes[routeIndex]!;
      if (!modelsUsed.includes(modelId)) modelsUsed.push(modelId);
      last = await runDaemonAttempt({ turn, roomId, prompt, modelId, handlers: h, announce: attemptNo === 0 });
      attemptNo += 1;
      if (last.turnId) turnIds.push(last.turnId);
      if (last.text) {
        // Keep attempts visually apart in the bubble (the stream already showed both).
        text = text && !text.endsWith("\n") ? `${text}\n\n${last.text}` : text + last.text;
      }

      const failed = last.outcome !== OUTCOME_COMPLETED && last.outcome !== OUTCOME_INTERRUPTED;
      if (!failed || turn.cancelled) break;

      // Route can't serve this turn (output cap / no credit): next route, now.
      if (isRouteLimitedError(last.errorMessage)) {
        if (routeIndex + 1 >= routes.length) {
          h.onConsoleChunk?.({ kind: "daemon:fallback", text: `sem rotas restantes — ${last.errorMessage ?? ""}` });
          break;
        }
        const from = modelId;
        routeIndex += 1;
        const to = routes[routeIndex]!;
        console.warn(`[daemon] room=${roomId} route ${from} limited "${last.errorMessage}" -> ${to}`);
        h.onConsoleChunk?.({ kind: "daemon:fallback", text: `${from} -> ${to} — ${last.errorMessage ?? ""}` });
        h.onActivity?.(["Capacidade do modelo esgotada, continuando por outra rota…"]);
        h.onStatus(`daemon fallback ${routeIndex}/${routes.length - 1}`);
        try {
          turn.sessionId = await ensureSession(roomId, opts.folder);
          await pushPermissions(turn.sessionId);
        } catch (err) {
          last = { outcome: 0, text: "", errorMessage: err instanceof Error ? err.message : String(err) };
          break;
        }
        prompt = `${RESUME_PROMPT}\n\nPedido original do usuário:\n\n${opts.prompt}`;
        continue;
      }

      if (!isTransientDaemonError(last.errorMessage)) break;
      if (resumeAttempts >= maxResumes) {
        h.onConnection?.({
          phase: "resume-gave-up",
          attempt: resumeAttempts,
          maxAttempts: maxResumes,
          runId: last.turnId,
          reason: last.errorMessage,
        });
        break;
      }

      resumeAttempts += 1;
      const waitMs = backoffMs[resumeAttempts - 1] ?? backoffMs[backoffMs.length - 1] ?? 30_000;
      console.warn(
        `[daemon] room=${roomId} turn=${last.turnId ?? "-"} transient "${last.errorMessage}" -> resume ${resumeAttempts}/${maxResumes} in ${waitMs}ms`,
      );
      h.onConnection?.({
        phase: "resume-retry",
        attempt: resumeAttempts,
        maxAttempts: maxResumes,
        runId: last.turnId,
        reason: last.errorMessage,
      });
      h.onConsoleChunk?.({
        kind: "daemon:resume",
        text: `tentativa ${resumeAttempts}/${maxResumes} em ${waitMs}ms — ${last.errorMessage ?? ""}`,
      });
      h.onActivity?.([`Conexão com o modelo caiu, retomando (${resumeAttempts}/${maxResumes})…`]);
      await waitOrStop(turn, waitMs);
      if (turn.cancelled) break;

      // A failed daemon turn does not keep its user message in the session
      // history (verified e2e), so the continuation always carries the
      // original request; tool results that did persist are reused.
      try {
        turn.sessionId = await ensureSession(roomId, opts.folder);
        await pushPermissions(turn.sessionId);
      } catch (err) {
        last = { outcome: 0, text: "", errorMessage: err instanceof Error ? err.message : String(err) };
        continue;
      }
      prompt = `${RESUME_PROMPT}\n\nPedido original do usuário:\n\n${opts.prompt}`;
      h.onConnection?.({
        phase: "resume-started",
        attempt: resumeAttempts,
        maxAttempts: maxResumes,
        runId: turn.sessionId,
      });
    }
  } finally {
    turn.wake?.();
    activeTurns.delete(roomId);
    h.onActivity?.([]);
  }

  const status = turn.cancelled || last.outcome === OUTCOME_INTERRUPTED
    ? "cancelled"
    : last.outcome === OUTCOME_COMPLETED
      ? "finished"
      : "error";
  const connectionLost = status === "error" && isTransientDaemonError(last.errorMessage);
  return {
    agentId: turn.sessionId,
    runId: turnIds[turnIds.length - 1],
    runIds: turnIds,
    resumed: resumeAttempts > 0 || modelsUsed.length > 1,
    resumeAttempts,
    connectionLost,
    model: modelsUsed[modelsUsed.length - 1],
    modelsUsed,
    status,
    endReason: status,
    errorMessage:
      status === "error"
        ? maskModelText(
            `${last.errorMessage || "turno falhou no daemon"}${modelsUsed.length > 1 ? ` (${modelsUsed.length} rotas tentadas)` : ""}`,
          )
        : undefined,
    finalText: text.trim() || undefined,
    streamedText: text,
  };
}

async function interruptCurrent(roomId: string, turn: RoomTurn): Promise<boolean> {
  if (!turn.sessionId) return false;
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

/** "Parar": interrupt the room's running turn. */
export async function cancelDaemonTurn(roomId: string): Promise<boolean> {
  const turn = activeTurns.get(roomId);
  if (!turn) return false;
  turn.cancelled = true;
  // Waiting to resume: no daemon turn is running, just stop the wait.
  if (turn.wake) {
    turn.wake();
    console.log(`[daemon] room=${roomId} stop during resume backoff`);
    return true;
  }
  if (!turn.turnId) return true; // interrupted right after sendMessage returns
  return interruptCurrent(roomId, turn);
}

/** "Nova conversa": forget the room's session so the next turn starts fresh. */
export async function resetDaemonSession(roomId: string): Promise<void> {
  unwatchRoomInteractions(roomId);
  const known = await loadSessionId(roomId);
  if (known) {
    await daemonClient()
      .deleteSession({ sessionId: known })
      .catch((err) => console.warn(`[daemon] room=${roomId} delete session failed:`, err instanceof Error ? err.message : err));
  }
  await saveSessionId(roomId, null);
}
