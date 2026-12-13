import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Agent, CursorAgentError, type SDKAgent } from "@cursor/sdk";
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

type PersistedAgent = { agentId: string };

let agentHandle: SDKAgent | null = null;
let agentBusy = false;

async function loadPersistedAgentId(): Promise<string | null> {
  try {
    const raw = await readFile(config.agentIdPath, "utf8");
    const parsed = JSON.parse(raw) as PersistedAgent;
    return typeof parsed.agentId === "string" && parsed.agentId ? parsed.agentId : null;
  } catch {
    return null;
  }
}

async function persistAgentId(agentId: string): Promise<void> {
  await mkdir(dirname(config.agentIdPath), { recursive: true });
  const payload: PersistedAgent = { agentId };
  await writeFile(config.agentIdPath, JSON.stringify(payload, null, 2), "utf8");
}

async function ensureAgent(): Promise<SDKAgent> {
  if (agentHandle) return agentHandle;

  const existingId = await loadPersistedAgentId();
  if (existingId) {
    try {
      agentHandle = await Agent.resume(existingId, {
        apiKey: config.cursorApiKey,
        model: { id: config.cursorModel },
        local: { cwd: config.cursorCwd },
      });
      console.log(`[agent] resumed ${agentHandle.agentId}`);
      return agentHandle;
    } catch (err) {
      console.warn("[agent] resume failed, creating new agent:", err instanceof Error ? err.message : err);
    }
  }

  agentHandle = await Agent.create({
    apiKey: config.cursorApiKey,
    model: { id: config.cursorModel },
    local: { cwd: config.cursorCwd },
  });
  await persistAgentId(agentHandle.agentId);
  console.log(`[agent] created ${agentHandle.agentId}`);
  return agentHandle;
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

export async function runChatTurn(opts: {
  text: string;
  images: ChatImage[];
  attachments: ChatAttachmentMeta[];
  handlers: StreamHandlers;
  target?: string;
  reopenWindow?: () => Promise<void>;
}): Promise<{ agentId: string; runId: string; status: string; endReason?: string }> {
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

    if (agentBusy) {
      throw new Error("A reply is already in progress. Wait for it to finish.");
    }

    agentBusy = true;
    try {
    const agent = await ensureAgent();
    const prompt = buildPrompt(opts.text, opts.attachments);
    if (!prompt.trim() && opts.images.length === 0) {
      throw new Error("Send text and/or a file.");
    }

    opts.handlers.onStatus(`agent=${agent.agentId}`);

    const message =
      opts.images.length > 0
        ? {
            text: prompt || "Analyze the attached image(s).",
            images: opts.images,
          }
        : prompt;

    const run = await agent.send(message, {
      model: { id: config.cursorModel },
    });

    console.log(`[agent] run started agentId=${agent.agentId} runId=${run.id}`);

    const describeEvent = (evt: unknown): string => {
      try {
        const text = JSON.stringify(evt) ?? String(evt);
        return text.length > 20_000 ? `${text.slice(0, 20_000)}…[truncado]` : text;
      } catch {
        return String(evt);
      }
    };

    for await (const event of run.stream()) {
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
        const name = "name" in event && typeof event.name === "string" ? event.name : "tool";
        const status =
          "status" in event && typeof event.status === "string" ? event.status : "running";
        opts.handlers.onActivity?.([`${name} (${status})`]);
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
        const status =
          "status" in event && typeof event.status === "string" ? event.status : "RUNNING";
        opts.handlers.onActivity?.([`Status: ${status}`]);
        opts.handlers.onConsoleChunk?.({
          kind: "sdk:status",
          text: describeEvent(event),
        });
        continue;
      }

      opts.handlers.onConsoleChunk?.({
        kind: `sdk:${String((event as { type?: unknown }).type || "event")}`,
        text: describeEvent(event),
      });
    }

    opts.handlers.onActivity?.([]);

    const result = await run.wait();
    return {
      agentId: agent.agentId,
      runId: run.id,
      status: result.status,
    };
  } catch (err) {
    if (err instanceof CursorAgentError) {
      throw new Error(`Failed to start the agent: ${err.message}`);
    }
    throw err;
  } finally {
    agentBusy = false;
  }
}

export async function resetAgentSession(): Promise<void> {
  if (agentHandle) {
    try {
      await agentHandle[Symbol.asyncDispose]();
    } catch {
      // ignore dispose errors
    }
    agentHandle = null;
  }
  await mkdir(dirname(config.agentIdPath), { recursive: true });
  await writeFile(config.agentIdPath, JSON.stringify({ agentId: null }, null, 2), "utf8");
}
