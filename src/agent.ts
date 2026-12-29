import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Agent, Cursor, CursorAgentError, type SDKAgent, type SDKConnectionState } from "@cursor/sdk";
import { config } from "./config.js";
import { runCdpChatTurn } from "./cdp/bridge.js";
import { cancelDaemonTurn, resetDaemonSession, runDaemonChatTurn } from "./daemon-agent.js";
import { journalModelLabel } from "./model-mask.js";
import { installRoomRules } from "./room-rules.js";
import type { StreamHandlers } from "./types.js";

export type { StreamHandlers } from "./types.js";

export type ChatImage = {
  data: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
};

export type ChatAttachmentMeta = {
  originalName: string;
  absolutePath: string;
  mimeType: string;
  kind: "image" | "file";
};

type PersistedAgent = { agentId: string | null };
type SDKRun = Awaited<ReturnType<SDKAgent["send"]>>;

type RoomAgentEntry = {
  agent: SDKAgent;
  run: SDKRun | null;
  /** Set by cancelRoomTurn so a pending reconnect does not start a new run. */
  cancelState?: { cancelled: boolean };
};

/** resumeTurn() attempts after the SDK's own transport retry gave up. */
const MAX_RESUME_ATTEMPTS = 3;
const RESUME_BACKOFF_MS = [5_000, 15_000, 30_000];

const TRANSPORT_ERROR_RE =
  /NGHTTP2|Stream closed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket hang up|network|UNAVAILABLE|fetch failed|connection (reset|closed|lost)|other side closed|premature close|aborted/i;

/** True for connection/transport losses (retryable); false for model/schema/limit errors. */
export function isTransportError(message: string): boolean {
  if (!message) return false;
  if (/run_limit_reached|structured_output|InvalidArgument|quota|unauthor|forbidden|401|403/i.test(message)) {
    return false;
  }
  return TRANSPORT_ERROR_RE.test(message);
}

function sleepCancellable(ms: number, state: { cancelled: boolean }): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (state.cancelled || Date.now() - started >= ms) return resolve();
      setTimeout(tick, Math.min(500, ms));
    };
    tick();
  });
}

/**
 * Test-only fault injection: BRIDGE_TEST_DROP_AFTER_MS=<ms> simulates a
 * NGHTTP2_INTERNAL_ERROR on the stream after <ms>. BRIDGE_TEST_DROP_TIMES
 * (default 1) = how many consecutive runs of a turn get dropped.
 */
function testDropMs(attemptIndex: number): number | undefined {
  const ms = Number(process.env.BRIDGE_TEST_DROP_AFTER_MS || 0);
  if (!ms) return undefined;
  const times = Number(process.env.BRIDGE_TEST_DROP_TIMES || 1);
  return attemptIndex < times ? ms : undefined;
}

type RunStreamOptions = {
  handlers: StreamHandlers;
  agentId: string;
  announceExecution: boolean;
  dropAfterMs?: number;
  onText: (text: string) => void;
};

/** Forward one SDK run's stream to the bridge handlers. Returns ms from the usage event to stream end. */
async function consumeRunStream(
  run: SDKRun,
  o: RunStreamOptions,
): Promise<{ usageToEndMs?: number }> {
  const h = o.handlers;
  let sawStreamEvent = false;
  let usageAt = 0;
  const dropAt = o.dropAfterMs ? Date.now() + o.dropAfterMs : 0;
  for await (const event of run.stream()) {
    if (dropAt && Date.now() >= dropAt) {
      throw new Error("Stream closed with error code NGHTTP2_INTERNAL_ERROR (simulado)");
    }
    if (!sawStreamEvent) {
      sawStreamEvent = true;
      if (o.announceExecution) {
        h.onRunInfo?.({ phase: "em_execucao", agentId: o.agentId, runId: run.id });
      }
    }
    if (event.type === "assistant") {
      for (const block of event.message.content) {
        if (block.type === "text" && block.text) {
          o.onText(block.text);
          h.onText(block.text);
        } else {
          h.onConsoleChunk?.({ kind: "sdk:assistant-block", text: describeEvent(block) });
        }
      }
      continue;
    }

    if (event.type === "tool_call") {
      const status = event.status || "running";
      h.onActivity?.([`${event.name} (${status})`]);
      // Structured evidence for the server (file edits, shell steps).
      // Real payload: {name, status, call_id, args, result:{status,value}}.
      const raw = event as unknown as Record<string, unknown>;
      h.onToolEvent?.({
        name: String(raw.name ?? event.name ?? "tool"),
        status: String(raw.status ?? status),
        callId:
          typeof raw.call_id === "string"
            ? raw.call_id
            : typeof raw.callId === "string"
              ? raw.callId
              : undefined,
        args: raw.args,
        result: raw.result,
        at: Date.now(),
      });
      h.onConsoleChunk?.({ kind: "sdk:tool_call", text: describeEvent(event) });
      continue;
    }

    if (event.type === "thinking") {
      h.onActivity?.(["Thinking…"]);
      h.onConsoleChunk?.({ kind: "sdk:thinking", text: describeEvent(event) });
      continue;
    }

    if (event.type === "status") {
      h.onActivity?.([`Status: ${event.status}`]);
      h.onConsoleChunk?.({ kind: "sdk:status", text: describeEvent(event) });
      continue;
    }

    if (event.type === "usage") {
      // The model is done. Tell the bubble now instead of at stream end, so a
      // long SDK close (FINISHED can lag tens of seconds) doesn't look stuck.
      usageAt = Date.now();
      h.onRunInfo?.({ phase: "finalizando", agentId: o.agentId, runId: run.id });
      h.onActivity?.(["Resposta recebida, encerrando…"]);
      h.onConsoleChunk?.({ kind: "sdk:usage", text: describeEvent(event) });
      continue;
    }

    if (event.type === "summary") {
      h.onActivity?.([`Resumo da conversa: ${event.status}${event.fallback ? " (fallback)" : ""}`]);
      h.onConsoleChunk?.({ kind: "sdk:summary", text: describeEvent(event) });
      continue;
    }

    if (event.type === "task") {
      if (event.text) h.onActivity?.([event.text]);
      h.onConsoleChunk?.({ kind: "sdk:task", text: describeEvent(event) });
      continue;
    }

    // system / user / request and any future event types: keep the full
    // payload in the console capture, never break the stream.
    h.onConsoleChunk?.({ kind: `sdk:${event.type}`, text: describeEvent(event) });
  }
  return { usageToEndMs: usageAt ? Date.now() - usageAt : undefined };
}

const roomAgents = new Map<string, RoomAgentEntry>();

function modelSelection() {
  return {
    id: config.cursorModel,
    ...(config.cursorModelParams.length ? { params: config.cursorModelParams } : {}),
  };
}

function agentOptions(cwd: string) {
  return {
    apiKey: config.cursorApiKey,
    model: modelSelection(),
    local: {
      cwd,
      // Load .cursor/rules, AGENTS.md and user MCP/settings from disk, like
      // the IDE agent does. (Setting sources are a local-runtime concept.)
      settingSources: ["project", "user"] as Array<"project" | "user">,
    },
  };
}

/**
 * Boot guard for backend=sdk: confirm the configured model (and params) are
 * actually available to this API key. Throws (service does not start in SDK
 * mode) instead of silently falling back to another model.
 */
export async function validateSdkModel(): Promise<void> {
  if (config.backend !== "sdk") return;
  const models = await Cursor.models.list({ apiKey: config.cursorApiKey });
  const ids = models.map((m) => m.id).filter(Boolean);
  if (!ids.includes(config.cursorModel)) {
    throw new Error(
      `[agent] CURSOR_MODEL=${config.cursorModel} is not available to this API key. ` +
        `Available models: ${ids.join(", ") || "(none)"}`,
    );
  }
  const match = models.find((m) => m.id === config.cursorModel);
  const definitions = match?.parameters ?? [];
  for (const param of config.cursorModelParams) {
    const def = definitions.find((d) => d.id === param.id);
    if (!def) {
      const valid = definitions.map((d) => d.id).filter(Boolean).join(", ") || "(none)";
      throw new Error(
        `[agent] CURSOR_MODEL_PARAMS: unknown parameter "${param.id}" for model ` +
          `${config.cursorModel}. Valid parameters: ${valid}`,
      );
    }
    const values = (def.values ?? []).map((v) => v.value).filter(Boolean) as string[];
    if (values.length && !values.includes(param.value)) {
      throw new Error(
        `[agent] CURSOR_MODEL_PARAMS: invalid value "${param.value}" for parameter ` +
          `${param.id} of model ${config.cursorModel}. Valid values: ${values.join(", ")}`,
      );
    }
  }
  // Journal shows only the cosmetic name; the real id/params live in the .env.
  console.log(`[agent] model ok id=${journalModelLabel()}`);
}

function agentFileFor(roomId: string): string {
  const safe = roomId.replace(/[^a-zA-Z0-9_-]/g, "_") || "default";
  return join(config.agentsDir, `${safe}.json`);
}

async function loadPersistedAgentId(roomId: string): Promise<string | null> {
  try {
    const raw = await readFile(agentFileFor(roomId), "utf8");
    const parsed = JSON.parse(raw) as PersistedAgent;
    return typeof parsed.agentId === "string" && parsed.agentId ? parsed.agentId : null;
  } catch {
    return null;
  }
}

async function persistAgentId(roomId: string, agentId: string): Promise<void> {
  const path = agentFileFor(roomId);
  await mkdir(dirname(path), { recursive: true });
  const payload: PersistedAgent = { agentId };
  await writeFile(path, JSON.stringify(payload, null, 2), "utf8");
}

async function ensureRoomAgent(roomId: string, cwd: string): Promise<RoomAgentEntry> {
  const existing = roomAgents.get(roomId);
  if (existing) return existing;

  const options = agentOptions(cwd);
  const existingId = await loadPersistedAgentId(roomId);
  if (existingId) {
    try {
      const agent = await Agent.resume(existingId, options);
      console.log(`[agent] room=${roomId} resumed ${agent.agentId}`);
      const entry: RoomAgentEntry = { agent, run: null };
      roomAgents.set(roomId, entry);
      return entry;
    } catch (err) {
      console.warn(
        `[agent] room=${roomId} resume failed, creating new agent:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const agent = await Agent.create(options);
  await persistAgentId(roomId, agent.agentId);
  console.log(`[agent] room=${roomId} created ${agent.agentId}`);
  const entry: RoomAgentEntry = { agent, run: null };
  roomAgents.set(roomId, entry);
  return entry;
}

function buildPrompt(text: string, attachments: ChatAttachmentMeta[]): string {
  const fileLines = attachments
    .filter((a) => a.kind === "file")
    .map((a) => `- ${a.originalName} (${a.mimeType}): ${a.absolutePath}`);

  if (fileLines.length === 0) return text;

  const header =
    "The user attached file(s). Read the content at the absolute path(s) below and answer using both the text and the attachments.\n" +
    fileLines.join("\n");

  if (!text.trim()) return header;
  return `${text.trim()}\n\n${header}`;
}

function describeEvent(evt: unknown): string {
  try {
    const text = JSON.stringify(evt) ?? String(evt);
    return text.length > 20_000 ? `${text.slice(0, 20_000)}…[truncado]` : text;
  } catch {
    return String(evt);
  }
}

/** Cancel the active SDK run of a room (the "Liberar" button in SDK mode). */
export async function cancelRoomTurn(roomId: string): Promise<boolean> {
  if (config.backend === "daemon") return cancelDaemonTurn(roomId);
  const entry = roomAgents.get(roomId);
  if (entry?.cancelState) entry.cancelState.cancelled = true;
  const run = entry?.run;
  if (!entry || !run) return Boolean(entry?.cancelState);
  try {
    if (run.supports("cancel")) {
      await run.cancel();
      console.log(`[agent] room=${roomId} run=${run.id} cancel requested`);
      return true;
    }
    console.warn(`[agent] room=${roomId} run=${run.id} cancel not supported by this run`);
    return false;
  } catch (err) {
    console.warn(
      `[agent] room=${roomId} cancel failed:`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

export async function runChatTurn(opts: {
  text: string;
  images: ChatImage[];
  attachments: ChatAttachmentMeta[];
  handlers: StreamHandlers;
  target?: string;
  reopenWindow?: () => Promise<void>;
  /** SDK mode: room whose agent/folder to use (ignored in CDP mode). */
  roomId?: string;
  folder?: string;
}): Promise<{
  agentId?: string;
  runId?: string;
  /** Every SDK run of the turn (more than one after resumeTurn). */
  runIds?: string[];
  resumed?: boolean;
  resumeAttempts?: number;
  status: string;
  endReason?: string;
  errorMessage?: string;
  /** Final failure was a transport loss (after all reconnection attempts). */
  connectionLost?: boolean;
  /** daemon: model key of the final attempt and every route tried. */
  model?: string;
  modelsUsed?: string[];
  finalText?: string;
  /** Text streamed across all runs of the turn. */
  streamedText?: string;
}> {
  if (config.backend === "cdp") {
    const prompt = buildPrompt(opts.text, opts.attachments);
    if (!prompt.trim()) {
      throw new Error("Send text (CDP mode cannot send images through the panel yet).");
    }
    if (opts.images.length > 0) {
      opts.handlers.onStatus("cdp: images ignored in this mode");
    }
    return await runCdpChatTurn({
      text: prompt,
      target: opts.target,
      handlers: opts.handlers,
      reopenWindow: opts.reopenWindow,
    });
  }

  if (config.backend === "daemon") {
    const prompt = buildPrompt(opts.text, opts.attachments);
    if (!prompt.trim()) throw new Error("Send text and/or a file.");
    if (opts.images.length > 0) opts.handlers.onStatus("daemon: images ignored in this mode");
    return await runDaemonChatTurn({
      prompt,
      handlers: opts.handlers,
      roomId: opts.roomId || "default",
      folder: opts.folder || config.cursorCwd,
    });
  }

  const roomId = opts.roomId || "default";
  const cwd = opts.folder || config.cursorCwd;
  // Bridge efficiency rule lives in .cursor/rules (loaded via settingSources).
  await installRoomRules(cwd);
  const entry = await ensureRoomAgent(roomId, cwd);
  if (entry.run) {
    throw new Error("A reply is already in progress. Wait for it to finish.");
  }

  const prompt = buildPrompt(opts.text, opts.attachments);
  if (!prompt.trim() && opts.images.length === 0) {
    throw new Error("Send text and/or a file.");
  }

  try {
    opts.handlers.onStatus(`agent=${entry.agent.agentId}`);

    const message =
      opts.images.length > 0
        ? {
            text: prompt || "Analyze the attached image(s).",
            images: opts.images.map((img) => ({
              data: img.data,
              mimeType: img.mimeType,
            })),
          }
        : prompt;

    const connectionListener = (state: SDKConnectionState) => {
      try {
        if (state.state === "reconnecting") {
          console.log(
            `[agent] room=${roomId} sdk reconnecting attempt=${state.attempt} trigger=${state.trigger?.errorClass ?? "-"}`,
          );
          opts.handlers.onConnection?.({
            phase: "sdk-reconnecting",
            attempt: state.attempt,
            runId: entry.run?.id,
            reason: state.trigger?.stallAborted
              ? "stall"
              : state.trigger?.errorClass || undefined,
          });
        } else {
          console.log(`[agent] room=${roomId} sdk connected`);
          opts.handlers.onConnection?.({ phase: "sdk-connected", attempt: 0, runId: entry.run?.id });
        }
      } catch {
        // a listener error must never abort the SDK retry
      }
    };
    const localSend = { onConnectionStateChange: connectionListener };

    let run = await entry.agent.send(message, { model: modelSelection(), local: localSend });
    entry.run = run;
    const cancelState = { cancelled: false };
    entry.cancelState = cancelState;
    console.log(`[agent] room=${roomId} run started agentId=${entry.agent.agentId} runId=${run.id}`);
    opts.handlers.onStatus(`sdk run=${run.id} model=${config.publicModelName}`);
    opts.handlers.onRunInfo?.({
      phase: "recebida",
      agentId: entry.agent.agentId,
      runId: run.id,
    });

    const runIds: string[] = [run.id];
    let resumeAttempts = 0;
    let streamedThisRun = "";
    let accumulated = "";
    let lastError: string | undefined;
    let notResumable: string | undefined;
    let result: Awaited<ReturnType<SDKRun["wait"]>>;
    let firstRun = true;

    for (;;) {
      const failAfter = testDropMs(firstRun ? 0 : resumeAttempts);
      streamedThisRun = "";
      let streamError: string | undefined;
      let usageToEndMs: number | undefined;
      try {
        const consumed = await consumeRunStream(run, {
          handlers: opts.handlers,
          agentId: entry.agent.agentId,
          announceExecution: firstRun,
          dropAfterMs: failAfter,
          onText: (t) => {
            streamedThisRun += t;
            accumulated += t;
          },
        });
        usageToEndMs = consumed.usageToEndMs;
      } catch (err) {
        // A stream that throws (instead of ending with status ERROR) is the
        // same transport loss seen from the iterator side.
        streamError = err instanceof Error ? err.message : String(err);
        console.warn(`[agent] room=${roomId} run=${run.id} stream threw: ${streamError}`);
      }

      opts.handlers.onActivity?.([]);
      if (!streamError) {
        opts.handlers.onRunInfo?.({
          phase: "finalizando",
          agentId: entry.agent.agentId,
          runId: run.id,
        });
        if (usageToEndMs != null) {
          console.log(
            `[agent] room=${roomId} run=${run.id} usage->stream-end=${usageToEndMs}ms`,
          );
        }
      }

      if (streamError && isTransportError(streamError)) {
        result = { id: run.id, status: "error", error: { message: streamError } };
      } else {
        try {
          result = await run.wait();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!isTransportError(msg)) throw err;
          result = { id: run.id, status: "error", error: { message: msg } };
        }
      }
      firstRun = false;

      const errMsg = result.error?.message || streamError || "";
      const transportLoss = result.status === "error" && isTransportError(errMsg);
      if (!transportLoss || cancelState.cancelled) break;

      lastError = errMsg;
      if (resumeAttempts >= MAX_RESUME_ATTEMPTS) {
        opts.handlers.onConnection?.({
          phase: "resume-gave-up",
          attempt: resumeAttempts,
          maxAttempts: MAX_RESUME_ATTEMPTS,
          runId: run.id,
          reason: errMsg,
        });
        break;
      }
      if (typeof entry.agent.resumeTurn !== "function") {
        opts.handlers.onConnection?.({
          phase: "resume-gave-up",
          attempt: resumeAttempts,
          maxAttempts: MAX_RESUME_ATTEMPTS,
          runId: run.id,
          reason: `${errMsg} (resumeTurn indisponível)`,
        });
        break;
      }

      resumeAttempts += 1;
      const waitMs = RESUME_BACKOFF_MS[resumeAttempts - 1] ?? 30_000;
      console.warn(
        `[agent] room=${roomId} run=${run.id} transport loss "${errMsg}" -> resumeTurn attempt ${resumeAttempts}/${MAX_RESUME_ATTEMPTS} in ${waitMs}ms`,
      );
      opts.handlers.onConnection?.({
        phase: "resume-retry",
        attempt: resumeAttempts,
        maxAttempts: MAX_RESUME_ATTEMPTS,
        runId: run.id,
        reason: errMsg,
      });
      // The SDK refuses resumeTurn() while it believes this process still
      // owns the dropped run ("may still run it"). A run whose stream died
      // is lost to us anyway: end it so its last checkpoint is released.
      if (run.status === "running" && run.supports("cancel")) {
        await run.cancel().catch((err) => {
          console.warn(
            `[agent] room=${roomId} run=${run.id} cancel before resume failed:`,
            err instanceof Error ? err.message : err,
          );
        });
      }
      await sleepCancellable(waitMs, cancelState);
      if (cancelState.cancelled) break;

      let resumed: SDKRun | null = null;
      try {
        resumed = await entry.agent.resumeTurn({ model: modelSelection(), local: localSend });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[agent] room=${roomId} resumeTurn attempt ${resumeAttempts} failed: ${msg}`);
        lastError = msg;
        if (isTransportError(msg) || /agent_busy|may still run it/i.test(msg)) {
          // Network still down (or checkpoint still settling): count it and retry.
          continue;
        }
        // Not resumable (e.g. the turn saved no checkpoint yet). Resending
        // the prompt automatically is unsafe (part of it may have run).
        notResumable = msg;
        opts.handlers.onConnection?.({
          phase: "resume-gave-up",
          attempt: resumeAttempts,
          maxAttempts: MAX_RESUME_ATTEMPTS,
          reason: msg,
        });
        break;
      }
      run = resumed;
      entry.run = run;
      runIds.push(run.id);
      console.log(`[agent] room=${roomId} resumeTurn attempt=${resumeAttempts} newRun=${run.id}`);
      opts.handlers.onStatus(`sdk resumed run=${run.id} model=${config.publicModelName}`);
      opts.handlers.onConnection?.({
        phase: "resume-started",
        attempt: resumeAttempts,
        maxAttempts: MAX_RESUME_ATTEMPTS,
        runId: run.id,
      });
    }

    // "Liberar" during a reconnect: the user stopped the turn, not the network.
    if (cancelState.cancelled && result.status === "error") {
      result = { ...result, status: "cancelled" };
    }
    const finalText = result.result?.trim() ? result.result.trim() : undefined;
    const resumed = runIds.length > 1;
    return {
      agentId: entry.agent.agentId,
      runId: run.id,
      runIds,
      resumed,
      resumeAttempts,
      status: result.status,
      endReason: result.status,
      errorMessage:
        result.status === "error"
          ? notResumable
            ? `${result.error?.message || lastError || "conexão perdida"}; retomada recusada pelo SDK: ${notResumable}`
            : result.error?.message || lastError
          : undefined,
      connectionLost:
        result.status === "error" && isTransportError(result.error?.message || lastError || ""),
      finalText,
      streamedText: accumulated,
    };
  } catch (err) {
    if (err instanceof CursorAgentError) {
      throw new Error(`Failed to start the agent: ${err.message}`);
    }
    throw err;
  } finally {
    entry.run = null;
    entry.cancelState = undefined;
  }
}

export async function resetAgentSession(roomId?: string): Promise<void> {
  if (config.backend === "daemon") {
    if (roomId) await resetDaemonSession(roomId);
    return;
  }
  const targets = roomId ? [roomId] : [...roomAgents.keys()];
  for (const id of targets) {
    const entry = roomAgents.get(id);
    if (entry) {
      try {
        await entry.agent[Symbol.asyncDispose]();
      } catch {
        // ignore dispose errors
      }
      roomAgents.delete(id);
    }
    const path = agentFileFor(id);
    await mkdir(dirname(path), { recursive: true });
    const payload: PersistedAgent = { agentId: null };
    await writeFile(path, JSON.stringify(payload, null, 2), "utf8").catch(() => undefined);
  }
  if (!roomId) {
    // Legacy single-agent file (pre per-room agents).
    await mkdir(dirname(config.agentIdPath), { recursive: true });
    const payload: PersistedAgent = { agentId: null };
    await writeFile(config.agentIdPath, JSON.stringify(payload, null, 2), "utf8").catch(
      () => undefined,
    );
  }
}
