import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Agent, Cursor, CursorAgentError, type SDKAgent } from "@cursor/sdk";
import { config } from "./config.js";
import { runCdpChatTurn } from "./cdp/bridge.js";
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
};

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
  console.log(
    `[agent] model ok id=${config.cursorModel} params=${
      config.cursorModelParams.map((p) => `${p.id}=${p.value}`).join(",") || "-"
    }`,
  );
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
  const entry = roomAgents.get(roomId);
  const run = entry?.run;
  if (!entry || !run) return false;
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
  status: string;
  endReason?: string;
  finalText?: string;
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

  const roomId = opts.roomId || "default";
  const cwd = opts.folder || config.cursorCwd;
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

    const run = await entry.agent.send(message, { model: modelSelection() });
    entry.run = run;
    console.log(`[agent] room=${roomId} run started agentId=${entry.agent.agentId} runId=${run.id}`);
    opts.handlers.onStatus(`sdk run=${run.id}`);
    opts.handlers.onRunInfo?.({
      phase: "recebida",
      agentId: entry.agent.agentId,
      runId: run.id,
    });

    let sawStreamEvent = false;
    for await (const event of run.stream()) {
      if (!sawStreamEvent) {
        sawStreamEvent = true;
        opts.handlers.onRunInfo?.({
          phase: "em_execucao",
          agentId: entry.agent.agentId,
          runId: run.id,
        });
      }
      if (event.type === "assistant") {
        for (const block of event.message.content) {
          if (block.type === "text" && block.text) {
            opts.handlers.onText(block.text);
          } else {
            opts.handlers.onConsoleChunk?.({
              kind: "sdk:assistant-block",
              text: describeEvent(block),
            });
          }
        }
        continue;
      }

      if (event.type === "tool_call") {
        const status = event.status || "running";
        opts.handlers.onActivity?.([`${event.name} (${status})`]);
        // Structured evidence for the server (file edits, shell steps).
        // Real payload: {name, status, call_id, args, result:{status,value}}.
        const raw = event as unknown as Record<string, unknown>;
        opts.handlers.onToolEvent?.({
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
        // Full event (args/result when present) goes to the console capture,
        // not just the short "name (status)" activity line.
        opts.handlers.onConsoleChunk?.({
          kind: "sdk:tool_call",
          text: describeEvent(event),
        });
        continue;
      }

      if (event.type === "thinking") {
        opts.handlers.onActivity?.(["Thinking…"]);
        opts.handlers.onConsoleChunk?.({
          kind: "sdk:thinking",
          text: describeEvent(event),
        });
        continue;
      }

      if (event.type === "status") {
        opts.handlers.onActivity?.([`Status: ${event.status}`]);
        opts.handlers.onConsoleChunk?.({
          kind: "sdk:status",
          text: describeEvent(event),
        });
        continue;
      }

      if (event.type === "summary") {
        opts.handlers.onActivity?.([
          `Resumo da conversa: ${event.status}${event.fallback ? " (fallback)" : ""}`,
        ]);
        opts.handlers.onConsoleChunk?.({
          kind: "sdk:summary",
          text: describeEvent(event),
        });
        continue;
      }

      if (event.type === "task") {
        if (event.text) opts.handlers.onActivity?.([event.text]);
        opts.handlers.onConsoleChunk?.({
          kind: "sdk:task",
          text: describeEvent(event),
        });
        continue;
      }

      // system / user / request / usage and any future event types: keep the
      // full payload in the console capture, never break the stream.
      opts.handlers.onConsoleChunk?.({
        kind: `sdk:${event.type}`,
        text: describeEvent(event),
      });
    }

    opts.handlers.onActivity?.([]);
    opts.handlers.onRunInfo?.({
      phase: "finalizando",
      agentId: entry.agent.agentId,
      runId: run.id,
    });

    const result = await run.wait();
    const finalText = result.result?.trim() ? result.result.trim() : undefined;
    return {
      agentId: entry.agent.agentId,
      runId: run.id,
      status: result.status,
      endReason: result.status,
      finalText,
    };
  } catch (err) {
    if (err instanceof CursorAgentError) {
      throw new Error(`Failed to start the agent: ${err.message}`);
    }
    throw err;
  } finally {
    entry.run = null;
  }
}

export async function resetAgentSession(roomId?: string): Promise<void> {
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
