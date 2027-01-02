import { config as loadEnv } from "dotenv";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

loadEnv();

const rootDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function optional(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value || undefined;
}

/** Parse "id=value,id=value" into SDK model parameter selections. */
function parseModelParams(raw?: string): Array<{ id: string; value: string }> {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq <= 0) throw new Error(`Invalid CURSOR_MODEL_PARAMS entry: ${part} (expected id=value)`);
      return { id: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim() };
    })
    .filter((p) => p.id && p.value);
}

const backendRaw = (process.env.BRIDGE_BACKEND || "cdp").trim().toLowerCase();
const backend = backendRaw === "sdk" ? "sdk" : backendRaw === "daemon" ? "daemon" : "cdp";

const cursorCwd = resolve(process.env.CURSOR_CWD || process.cwd());
const dataDir = resolve(process.env.BRIDGE_DATA_DIR?.trim() || resolve(rootDir, "data"));

export const config = {
  rootDir,
  port: Number(process.env.PORT || 8787),
  bindHost: process.env.BIND_HOST?.trim() || "0.0.0.0",
  bridgePassword: required("BRIDGE_PASSWORD"),
  sessionSecret: required("BRIDGE_SESSION_SECRET"),
  backend: backend as "cdp" | "sdk" | "daemon",
  // backend=daemon: agent-host daemon (private inference via an OpenAI-compatible gateway).
  daemonSocket: process.env.DAEMON_SOCKET?.trim() || "/home/bridge/pi-daemon/daemon.sock",
  // Client module generated from the daemon bundle (scripts/make-daemon-client.mjs).
  daemonClientModule:
    process.env.DAEMON_CLIENT_MODULE?.trim() || "/home/bridge/pi-daemon/bin/daemon-client.cjs",
  // Model key from private-inference.toml ([model.<key>]).
  daemonModel: process.env.DAEMON_MODEL?.trim() || "deepseek-flash",
  // Label shown in /api/health and the UI.
  daemonModelLabel: process.env.DAEMON_MODEL_LABEL?.trim() || "DeepSeek Flash (cliproxy)",
  // Model keys (private-inference.toml) tried in order when the current route hits
  // its output cap or runs out of credit.
  daemonModelFallbacks: (process.env.DAEMON_MODEL_FALLBACKS ?? "deepseek-v41-chutes,deepseek-flash-cc,deepseek-flash-cc2,deepseek-flash-mix")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // Model name shown to users (UI, health, logs). Real routes never leave the server.
  publicModelName: process.env.PUBLIC_MODEL_NAME?.trim() || "grok-4.7",
  // Daemon-side retries of a failed model call within one turn (AgentHostTurnOptions.max_retries).
  daemonModelRetries: Math.max(1, Math.min(20, Number(process.env.DAEMON_MODEL_RETRIES ?? 6) || 6)),
  // Times the bridge resumes a daemon turn that died on a transient model/gateway error.
  daemonResumeMax: Math.max(0, Math.min(5, Number(process.env.DAEMON_RESUME_MAX ?? 3) || 0)),
  // Answer the daemon's exec approvals (delete, MCP, …) automatically: rooms run
  // tools without asking. "false" shows them as an Allow/Deny card instead.
  daemonAutoApprove: (process.env.DAEMON_AUTO_APPROVE ?? "true").trim().toLowerCase() !== "false",
  cursorApiKey: optional("CURSOR_API_KEY") || "",
  cursorCwd,
  cursorModel: process.env.CURSOR_MODEL?.trim() || "muse-ember-1.1",
  // SDK model params as "id=value,id=value" (e.g. "reasoning=high").
  cursorModelParams: parseModelParams(process.env.CURSOR_MODEL_PARAMS),
  cursorCdpUrl: (process.env.CURSOR_CDP_URL || "http://127.0.0.1:9222").replace(/\/$/, ""),
  // Prefer Cursor window whose title/workspace matches this (default: pasta do CURSOR_CWD).
  cursorCdpTarget: (optional("CURSOR_CDP_TARGET") || basename(cursorCwd)).toLowerCase(),
  adminUser: (optional("BRIDGE_ADMIN_USER") || "").toLowerCase(),
  adminPassword: optional("BRIDGE_ADMIN_PASSWORD") || "",
  workspacesBase: resolve(process.env.WORKSPACES_BASE?.trim() || dirname(cursorCwd)),
  workspaceEstRamMb: Number(process.env.WORKSPACE_EST_RAM_MB || 2000),
  workspaceEstDiskMb: Number(process.env.WORKSPACE_EST_DISK_MB || 4000),
  workspaceEstDiskSharedMb: Number(process.env.WORKSPACE_EST_DISK_SHARED_MB || 600),
  maxWorkspaces: Number(process.env.MAX_WORKSPACES || 0),
  cursorBin: process.env.CURSOR_BIN?.trim() || "/usr/share/cursor/cursor",
  cursorUserDataDir:
    process.env.CURSOR_USER_DATA_DIR?.trim() ||
    resolve(process.env.HOME || "/home/bridge", ".config", "Cursor"),
  cursorDisplay: process.env.CURSOR_DISPLAY?.trim() || ":99",
  cursorRuntimeDir:
    process.env.CURSOR_RUNTIME_DIR?.trim() ||
    process.env.XDG_RUNTIME_DIR?.trim() ||
    resolve(process.env.HOME || "/home/bridge", ".runtime"),
  cdpPollMs: Number(process.env.CDP_POLL_MS || 400),
  // Soft window / extension slice while the agent is active (not a hard wall).
  cdpTimeoutMs: Number(process.env.CDP_TIMEOUT_MS || 600_000),
  // Absolute cap for a single CDP turn (default 45 min).
  cdpMaxTimeoutMs: Number(process.env.CDP_MAX_TIMEOUT_MS || 2_700_000),
  // Consecutive time without a readable Cursor window before the turn stops as timeout.
  cdpStallMaxMs: Number(process.env.CDP_STALL_MAX_MS || 180_000),
  // Quiet gap after the assistant text stops changing before the turn is
  // considered finished and the console is released (default 8s).
  cdpIdleGraceMs: Number(process.env.CDP_IDLE_GRACE_MS || 8_000),
  // If only a long-running shell command remains and nothing in the chat
  // changes for this long, release the console (default 3 min).
  cdpShellStaleMs: Number(process.env.CDP_SHELL_STALE_MS || 180_000),
  // Close extra-tab windows after this many idle minutes. 0 disables it.
  roomIdleCloseMin: Number(process.env.ROOM_IDLE_CLOSE_MIN || 0),
  // Refuse a new turn when the data disk has less than this many MB free.
  diskMinFreeMb: Number(process.env.DISK_MIN_FREE_MB || 500),
  // Per-turn console log cap. Past this, the recorder marks truncation and
  // stops appending instead of growing without bound (default 50 MB).
  consoleMaxMb: Number(process.env.CONSOLE_MAX_MB || 50),
  // After a turn ends early (shell-background/released/timeout/stall), keep
  // capturing in the background until Cursor is idle this long (default 30s).
  consoleTailIdleMs: Number(process.env.CONSOLE_TAIL_IDLE_MS || 30_000),
  // Hard cap for that background tail (default 45 min).
  consoleTailMaxMs: Number(process.env.CONSOLE_TAIL_MAX_MS || 2_700_000),
  // ~/.cursor/projects holds per-workspace terminals/ and agent-transcripts/.
  cursorProjectsDir:
    process.env.CURSOR_PROJECTS_DIR?.trim() ||
    resolve(process.env.HOME || "/home/bridge", ".cursor", "projects"),
  // Hide the fixed Geral tab. Extra tabs stay. The Cursor window for CURSOR_CWD can stay open.
  geralDisabled: process.env.GERAL_DISABLED === "1",
  // Commit and push the active tab. Off unless both are set.
  publishEnabled: process.env.PUBLISH_ENABLED === "1",
  publishUsers: (process.env.PUBLISH_USERS || "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean),
  dataDir,
  // Inside the agent cwd so local tools can read attachments.
  uploadsDir: resolve(cursorCwd, ".cursor-web-bridge-uploads"),
  publicDir: resolve(rootDir, "public"),
  agentIdPath: resolve(dataDir, "agent-id.json"),
  // Per-room SDK agents (backend=sdk): one persisted agentId per room.
  agentsDir: resolve(dataDir, "agents"),
  historyPath: resolve(dataDir, "room-history.jsonl"),
  artifactsPath: resolve(dataDir, "artifacts.json"),
  cookieName: "bridge_session",
  maxUploadBytes: 10 * 1024 * 1024,
  rtcIceServers: buildIceServers(),
};

function buildIceServers(): Array<{
  urls: string | string[];
  username?: string;
  credential?: string;
}> {
  const stun = (process.env.RTC_STUN_URLS || "stun:stun.l.google.com:19302")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const servers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [];
  if (stun.length) servers.push({ urls: stun.length === 1 ? stun[0]! : stun });

  const turnUrls = (process.env.RTC_TURN_URLS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const turnUser = optional("RTC_TURN_USER");
  const turnPass = optional("RTC_TURN_PASS");
  if (turnUrls.length && turnUser && turnPass) {
    servers.push({
      urls: turnUrls.length === 1 ? turnUrls[0]! : turnUrls,
      username: turnUser,
      credential: turnPass,
    });
  }
  return servers;
}

if (config.backend === "sdk" && !config.cursorApiKey) {
  throw new Error("BRIDGE_BACKEND=sdk requires CURSOR_API_KEY");
}

export type BridgeConfig = typeof config;
