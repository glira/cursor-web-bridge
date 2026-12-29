import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { config } from "./config.js";
import { journalModelLabel, maskingEnabled, maskModelDeep, maskModelText } from "./model-mask.js";
import {
  respondToDecision,
  summarizeChoice,
  validateAnswers,
  watchKnownRooms,
  type DecisionAnswer,
} from "./daemon-interactions.js";
import {
  checkLoginRateLimit,
  clearLoginRateLimit,
  clearSessionCookie,
  getSessionUser,
  isAuthenticated,
  passwordsMatch,
  requireAdmin,
  requireAuth,
  setSessionCookie,
  validateDisplayName,
} from "./auth.js";
import {
  cancelRoomTurn,
  resetAgentSession,
  runChatTurn,
  validateSdkModel,
  type ChatAttachmentMeta,
  type ChatImage,
} from "./agent.js";
import { checkDaemon } from "./daemon-client.js";
import { checkCdpHealth, clickDecision, cursorWindowOpen, inspectCursorWindow, requestTurnRelease, tailConsoleAfterTurn } from "./cdp/bridge.js";
import {
  clearConsoles,
  recoverInterruptedConsoles,
  removeConsole,
  resolveConsoleDownload,
  startRecorder,
} from "./console-recorder.js";
import { storeUploadedFile } from "./uploads.js";
import {
  createFileReadStream,
  downloadFileName,
  extractTmpBasenameCandidates,
  extractTmpPaths,
  filterExistingTmpPaths,
  clearArtifacts,
  listArtifacts,
  registerArtifacts,
  resolveSafeTmpPath,
  zipDirectoryToTemp,
} from "./artifacts.js";
import {
  appendHistory,
  clearHistory,
  deleteHistoryMessage,
  HISTORY_PAGE,
  historyFile,
  loadHistoryPage,
  loadRunProgress,
  newRunRecord,
  reconcileInterruptedRunsForRoom,
  saveRunProgress,
  setRunState,
  updateHistoryConsoleLog,
  updateHistoryMessageText,
  withSlimRuns,
  type RunRecord,
  type RunState,
  type RunStep,
} from "./history.js";
import type { ToolEventInfo } from "./types.js";
import {
  broadcast,
  buildSnapshot,
  claimDecision,
  clearPendingDecision,
  getBusyBy,
  getCursorWorkingReason,
  getPendingDecision,
  heartbeatPresence,
  isCursorWorking,
  isRoomBusy,
  joinRtc,
  leaveRtc,
  listRtcPeers,
  newMessageId,
  publishArtifacts,
  relayRtcSignal,
  releaseDecisionClaim,
  setCursorWorking,
  setPendingDecision,
  setRoomBusy,
  getStreamingMessageId,
  setStreamingMessageId,
  touchRoomActivity,
  subscribe,
  subscribeStatus,
} from "./room.js";
import { apiError, localeFromContext, tApi } from "./locale.js";
import {
  createUser,
  defaultRoomId,
  deleteUser,
  findUserById,
  findUserByUsername,
  GENERAL_ROOM_ID,
  getRoom,
  initStore,
  listRooms,
  listUsers,
  verifyPassword,
  type RoomRecord,
} from "./store.js";
import { publishFolder } from "./publish.js";
import {
  checkCapacity,
  createWorkspace,
  diskFreeMb,
  deleteWorkspace,
  ensureAllWindows,
  ensureRoomWindow,
  prepareWorkspaceBase,
  recentCursorFileActivity,
  startIdleWindowCloser,
  type Capacity,
} from "./workspaces.js";

const app = new Hono();

/** Pending "who stopped" marker per room, consumed when the turn finalizes as interrupted. */
const stopRequests = new Map<string, { name: string; at: number }>();

function isResponse(value: RoomRecord | Response): value is Response {
  return value instanceof Response;
}

async function readyRoom(c: Parameters<typeof apiError>[0], roomId: string): Promise<RoomRecord | Response> {
  let id = roomId.trim();
  if (!id) id = await defaultRoomId();
  if (config.geralDisabled && id === GENERAL_ROOM_ID) return apiError(c, "room_disabled", 404);
  const room = await getRoom(id);
  if (!room || (config.geralDisabled && room.id === GENERAL_ROOM_ID)) {
    return apiError(c, "room_unknown", 404);
  }
  if (room.status !== "ready") return apiError(c, "room_not_ready", 409);
  return room;
}

/** Deep-search a small SDK payload for the first string under any of `keys`. */
function findStringIn(value: unknown, keys: string[], depth = 0): string | undefined {
  if (value == null || depth > 4) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findStringIn(item, keys, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of keys) {
      if (typeof obj[key] === "string" && obj[key]) return obj[key] as string;
    }
    for (const v of Object.values(obj)) {
      const hit = findStringIn(v, keys, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

function findNumberIn(value: unknown, keys: string[], depth = 0): number | undefined {
  if (value == null || depth > 4) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findNumberIn(item, keys, depth + 1);
      if (hit != null) return hit;
    }
    return undefined;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of keys) {
      if (typeof obj[key] === "number" && Number.isFinite(obj[key])) return obj[key] as number;
    }
    for (const v of Object.values(obj)) {
      const hit = findNumberIn(v, keys, depth + 1);
      if (hit != null) return hit;
    }
  }
  return undefined;
}

const STEP_LABELS: Record<RunStep["kind"], string> = {
  test: "Testes",
  commit: "Commit",
  push: "Push",
  deploy: "Deploy",
  shell: "Shell",
  tool: "Ferramenta",
};

const TEST_SEGMENT_RE =
  /\b(npm|pnpm|yarn|bun)\b[^|;&\n]*\btest\b|\bjest\b|\bvitest\b|playwright\s+test|\bpytest\b|go\s+test|cargo\s+test|make\s+test|\btypecheck\b|tsc\s+--noEmit/;

/** Classify one shell command into git/test stages (compound commands yield several). */
export function classifyShellCommand(command: string): Array<RunStep["kind"]> {
  const kinds: Array<RunStep["kind"]> = [];
  const pushKind = (k: RunStep["kind"]) => {
    if (!kinds.includes(k)) kinds.push(k);
  };
  for (const rawSeg of command.split(/&&|;|\n/)) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (/\bgit\s+push\b/.test(seg)) pushKind("push");
    else if (/\bgit\s+commit\b/.test(seg)) pushKind("commit");
    else if (/\bfly\s+deploy\b|\bvercel\s+deploy\b|\brailway\s+up\b|\bdocker\s+push\b|\bkubectl\s+apply\b/.test(seg))
      pushKind("deploy");
    else if (TEST_SEGMENT_RE.test(seg)) pushKind("test");
  }
  return kinds;
}

/** Length of the stored text for one message, read back from history.jsonl. */
async function diskTextLength(roomId: string, messageId: string): Promise<number | undefined> {
  try {
    const raw = await readFile(historyFile(roomId), "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { id?: string; text?: string };
        if (parsed.id === messageId) return parsed.text?.length;
      } catch {
        // skip bad line
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function redactCommand(command: string): string {
  return command
    .slice(0, 200)
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "$1=***");
}

function primaryStepKind(kinds: Array<RunStep["kind"]>): RunStep["kind"] {
  for (const k of ["push", "commit", "deploy", "test"] as const) {
    if (kinds.includes(k)) return k;
  }
  return "shell";
}

function mapFinalRunState(backend: string, status: string, endReason: string): RunState {
  if (backend === "cdp" && ["shell-background", "released", "timeout", "stall", "empty"].includes(endReason)) {
    return "aguardando_reconciliacao";
  }
  const s = (status || "").toLowerCase();
  if (s === "failed" || s === "error" || s === "falha") return "falha";
  if (s === "cancelled" || s === "canceled" || s === "interrupted" || s === "aborted") return "interrompida";
  return "concluida";
}

function capacityBody(error: unknown): { error: string; capacity?: Capacity } | null {
  if (!(error instanceof Error)) return null;
  if (error.message !== "workspace_blocked" && error.message !== "workspace_warn") return null;
  const capacity = (error as Error & { capacity?: Capacity }).capacity;
  return { error: error.message, capacity };
}

/** Static assets served by serveStatic (revalidated via ETag, not no-store). */
const STATIC_ASSET_RE = /\.(?:js|css|svg|png|ico|webp|woff2?)$/i;
const assetEtags = new Map<string, { mtimeMs: number; size: number; etag: string }>();

async function assetEtag(urlPath: string): Promise<string | null> {
  const rel = decodeURIComponent(urlPath).replace(/^\/+/, "");
  const abs = resolve(config.publicDir, rel);
  if (abs !== config.publicDir && !abs.startsWith(`${config.publicDir}/`)) return null;
  let st;
  try {
    st = await stat(abs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const hit = assetEtags.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.etag;
  const hash = createHash("sha1").update(await readFile(abs)).digest("base64url").slice(0, 16);
  const etag = `"${hash}"`;
  assetEtags.set(abs, { mtimeMs: st.mtimeMs, size: st.size, etag });
  return etag;
}

app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (c.req.method === "GET" && !path.startsWith("/api/") && STATIC_ASSET_RE.test(path)) {
    const etag = await assetEtag(path).catch(() => null);
    if (etag) {
      // Browser may keep the file but must revalidate: a reload costs a 304.
      c.header("Cache-Control", "no-cache");
      c.header("ETag", etag);
      const ifNoneMatch = c.req.header("if-none-match") || "";
      if (ifNoneMatch.split(",").some((v) => v.trim().replace(/^W\//, "") === etag)) {
        return c.body(null, 304);
      }
      await next();
      return;
    }
  }
  c.header("Cache-Control", "no-store");
  await next();
});

/** Large console events go to the browser as a short summary (full text stays in the .log). */
const CONSOLE_SSE_MAX = 1500;

export function summarizeConsoleChunk(kind: string, text: string): string {
  if (text.length <= CONSOLE_SSE_MAX) return text;
  if (kind.startsWith("sdk:")) {
    try {
      const evt = JSON.parse(text) as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of ["type", "name", "status", "call_id"]) {
        if (typeof evt[key] === "string" && evt[key]) parts.push(`${key}=${evt[key] as string}`);
      }
      const command = findStringIn(evt.args, ["command", "cmd", "script"]);
      const path = findStringIn(evt.args, ["path", "filePath", "file_path", "target"]);
      if (command) parts.push(`cmd=${command.slice(0, 300)}`);
      else if (path) parts.push(`path=${path.slice(0, 300)}`);
      const exitCode = findNumberIn(evt.result, ["exitCode", "exit_code"]);
      if (exitCode != null) parts.push(`exit=${exitCode}`);
      if (parts.length) return `${parts.join(" ")} … [${text.length} chars no log completo]`;
    } catch {
      // not JSON: fall through to plain truncation
    }
  }
  return `${text.slice(0, CONSOLE_SSE_MAX)}… [${text.length} chars no log completo]`;
}

app.get("/", async (c) => {
  const file = isAuthenticated(c) ? "chat.html" : "login.html";
  const html = await readFile(join(config.publicDir, file), "utf8");
  return c.html(html);
});

app.get("/chat", async (c) => {
  if (!isAuthenticated(c)) return c.redirect("/");
  const html = await readFile(join(config.publicDir, "chat.html"), "utf8");
  return c.html(html);
});

app.get("/login", async (c) => {
  if (isAuthenticated(c)) return c.redirect("/chat");
  const html = await readFile(join(config.publicDir, "login.html"), "utf8");
  return c.html(html);
});

app.post("/api/login", async (c) => {
  const limit = checkLoginRateLimit(c);
  if (!limit.ok) {
    c.header("Retry-After", String(limit.retryAfterSec));
    return apiError(c, "too_many_attempts", 429);
  }

  let password = "";
  let usernameRaw = "";
  const contentType = c.req.header("content-type") || "";
  if (contentType.includes("application/json")) {
    const body = await c.req.json<{ password?: string; username?: string }>();
    password = body.password ?? "";
    usernameRaw = body.username ?? "";
  } else {
    const form = await c.req.parseBody();
    password = typeof form.password === "string" ? form.password : "";
    usernameRaw = typeof form.username === "string" ? form.username : "";
  }

  const account = await findUserByUsername(usernameRaw);
  if (!account || !(await verifyPassword(account.passwordHash, password))) {
    return apiError(c, "invalid_login", 401);
  }

  clearLoginRateLimit(c);
  const session = setSessionCookie(c, {
    userId: account.id,
    role: account.role,
    displayName: account.displayName,
  });
  return c.json({
    ok: true,
    clientId: session.clientId,
    displayName: session.displayName,
    role: session.role,
  });
});

app.post("/api/logout", async (c) => {
  const user = getSessionUser(c);
  if (user) leaveRtc(user.clientId);
  clearSessionCookie(c);
  return c.json({ ok: true });
});

app.get("/api/me", async (c) => {
  const user = getSessionUser(c);
  const account = user ? await findUserById(user.userId) : null;
  let requested = (c.req.query("room") || "").trim();
  if (!requested || (config.geralDisabled && requested === GENERAL_ROOM_ID)) {
    requested = await defaultRoomId();
  }
  const room = user ? await getRoom(requested) : null;
  const active =
    room && room.status === "ready" && !(config.geralDisabled && room.id === GENERAL_ROOM_ID)
      ? room
      : null;
  // Self-heal a stale cursorWorking flag: if the flag is set (but not for a
  // pending decision) and the window is actually idle, clear it. Without
  // this, a flag set by a since-finished background task could stick
  // forever because the disabled send button prevented any new submit
  // from triggering the chat guard's re-inspection.
  if (
    active &&
    config.backend === "cdp" &&
    isCursorWorking(active.id) &&
    getCursorWorkingReason(active.id) !== "decision"
  ) {
    const inspected = await inspectCursorWindow(active.cdpTitle).catch(() => null);
    if (inspected?.state === "idle") {
      setCursorWorking(active.id, null);
      console.log(`[chat] clear stale cursorWorking room=${active.id} via /api/me`);
    }
  }
  const rooms = user ? await listRooms() : [];
  const publish = Boolean(
    account && config.publishEnabled && config.publishUsers.includes(account.username),
  );
  return c.json({
    authenticated: Boolean(user),
    backend: config.backend,
    clientId: user?.clientId ?? null,
    userId: user?.userId ?? null,
    role: user?.role ?? null,
    displayName: user?.displayName ?? null,
    liveRoom: await defaultRoomId(),
    publish,
    room: active?.id ?? null,
    busy: active ? isRoomBusy(active.id) : false,
    busyBy: active ? getBusyBy(active.id) : null,
    cursorWorking: active ? isCursorWorking(active.id) : false,
    cursorWorkingReason: active ? getCursorWorkingReason(active.id) : null,
    pendingDecision: active ? getPendingDecision(active.id) : null,
    rooms: rooms.map((item) => ({
      id: item.id,
      title: item.title,
      status: item.status,
      statusError: item.statusError || "",
      sharedDeps: item.sharedDeps,
      removable: item.removable,
      busy: isRoomBusy(item.id),
      busyBy: getBusyBy(item.id),
      cursorWorking: isCursorWorking(item.id),
      cursorWorkingReason: getCursorWorkingReason(item.id),
    })),
    rtc: {
      iceServers: config.rtcIceServers,
      peers: listRtcPeers(),
    },
  });
});

app.post("/api/rtc/join", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  const result = joinRtc({
    clientId: user.clientId,
    displayName: user.displayName,
  });
  return c.json({
    ok: true,
    self: result.self,
    peers: result.peers,
    iceServers: config.rtcIceServers,
  });
});

app.post("/api/rtc/leave", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  leaveRtc(user.clientId);
  return c.json({ ok: true, peers: listRtcPeers() });
});

app.post("/api/rtc/signal", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  let body: {
    toClientId?: string;
    type?: string;
    sdp?: unknown;
    candidate?: unknown;
  };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, "invalid_json", 400);
  }
  const toClientId = typeof body.toClientId === "string" ? body.toClientId : "";
  const signalType = typeof body.type === "string" ? body.type : "";
  if (!toClientId || !signalType) {
    return apiError(c, "signal_required", 400);
  }
  if (toClientId === user.clientId) {
    return apiError(c, "invalid_destination", 400);
  }
  const ok = relayRtcSignal({
    fromClientId: user.clientId,
    fromDisplayName: user.displayName,
    toClientId,
    payload: {
      type: signalType,
      sdp: body.sdp,
      candidate: body.candidate,
    },
  });
  if (!ok) {
    return apiError(c, "peer_offline", 409);
  }
  return c.json({ ok: true });
});

app.get("/api/health", async (c) => {
  const freeMb = await diskFreeMb(config.dataDir);
  const diskOk = freeMb >= config.diskMinFreeMb;
  if (config.backend === "cdp") {
    const cdp = await checkCdpHealth();
    const rooms = await listRooms();
    const roomWindows = [];
    for (const room of rooms) {
      const ready = room.status === "ready";
      const inspected = ready
        ? await inspectCursorWindow(room.cdpTitle).catch(() => null)
        : null;
      roomWindows.push({
        id: room.id,
        title: room.cdpTitle,
        status: room.status,
        busy: isRoomBusy(room.id),
        // Real window state + recent agent file activity, so deploys and
        // backend switches can wait for true idleness instead of guessing
        // from the bridge's own busy flag alone.
        cursor: inspected
          ? { state: inspected.state, reason: inspected.reason }
          : { state: "unknown", reason: ready ? "inspect-failed" : "not-ready" },
        filesRecent: ready
          ? await recentCursorFileActivity(room.folder, 5 * 60_000).catch(() => true)
          : true,
        open: ready ? await cursorWindowOpen(room.cdpTitle) : false,
      });
    }
    const ok = cdp.ok && diskOk;
    return c.json(
      {
        ok,
        backend: "cdp",
        model: null,
        cdp,
        rooms: roomWindows,
        diskFreeMb: freeMb,
      },
      ok ? 200 : 503,
    );
  }

  if (config.backend === "daemon") {
    const daemon = await checkDaemon();
    const rooms = await listRooms().catch(() => []);
    const ok = daemon.ok && diskOk;
    return c.json(
      {
        ok,
        backend: "daemon",
        cwd: config.cursorCwd,
        model: config.publicModelName,
        modelLabel: config.publicModelName,
        daemon,
        rooms: rooms.map((room) => ({
          id: room.id,
          title: room.cdpTitle,
          status: room.status,
          busy: isRoomBusy(room.id),
        })),
        diskFreeMb: freeMb,
      },
      ok ? 200 : 503,
    );
  }

  const ok = Boolean(config.cursorApiKey) && diskOk;
  const rooms = await listRooms().catch(() => []);
  return c.json(
    {
      ok,
      backend: "sdk",
      cwd: config.cursorCwd,
      // Cosmetic name only; the real CURSOR_MODEL/params stay in the .env.
      model: config.publicModelName,
      modelLabel: config.publicModelName,
      rooms: rooms.map((room) => ({
        id: room.id,
        title: room.cdpTitle,
        status: room.status,
        busy: isRoomBusy(room.id),
      })),
      diskFreeMb: freeMb,
    },
    ok ? 200 : 503,
  );
});

app.get("/api/events", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;

  return streamSSE(c, async (stream) => {
    let closed = false;
    const send = (event: { type: string; data: unknown; at: number }) => {
      if (closed) return;
      void stream.writeSSE({
        event: event.type,
        data: JSON.stringify(event.data),
      });
    };

    const unsubscribe = subscribe({
      roomId: room.id,
      clientId: user.clientId,
      displayName: user.displayName,
      send,
    });

    // Reconnect means "the user is back": bring the Cursor window up right away
    // instead of waiting for the next message. CDP mode only — in SDK mode
    // there is no IDE window to manage and spawning one wastes RAM.
    if (config.backend === "cdp" && room.status === "ready") {
      try {
        if (!(await cursorWindowOpen(room.cdpTitle))) {
          void ensureRoomWindow(room).catch((err) => {
            console.warn(
              `[workspace] reopen on subscribe ${room.id}`,
              err instanceof Error ? err.message : err,
            );
          });
        }
      } catch (err) {
        console.warn(
          `[workspace] reopen check ${room.id}`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    const snapshot = await buildSnapshot(room.id);
    await stream.writeSSE({
      event: "snapshot",
      data: JSON.stringify(maskModelDeep(snapshot)),
    });

    const heartbeat = setInterval(() => {
      heartbeatPresence(user.clientId, user.displayName);
      void stream.writeSSE({
        event: "ping",
        data: JSON.stringify({ t: Date.now() }),
      });
    }, 15_000);

    // Keep the SSE connection open until the client disconnects.
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        resolve();
      };
      c.req.raw.signal.addEventListener("abort", onAbort);
      if (c.req.raw.signal.aborted) onAbort();
    });
  });
});

app.get("/api/rooms/events", requireAuth, async (c) => {
  return streamSSE(c, async (stream) => {
    let closed = false;
    const unsubscribe = subscribeStatus((event) => {
      if (closed) return;
      void stream.writeSSE({ event: event.type, data: JSON.stringify(event.data) });
    });
    const heartbeat = setInterval(() => {
      void stream.writeSSE({ event: "ping", data: JSON.stringify({ t: Date.now() }) });
    }, 15_000);
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        resolve();
      };
      c.req.raw.signal.addEventListener("abort", onAbort);
      if (c.req.raw.signal.aborted) onAbort();
    });
  });
});

app.get("/api/artifacts", requireAuth, async (c) => {
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  return c.json({ artifacts: await listArtifacts(room.id) });
});

app.get("/api/history", requireAuth, async (c) => {
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  const before = (c.req.query("before") || "").trim();
  const rawLimit = Number(c.req.query("limit"));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : HISTORY_PAGE;
  const page = await loadHistoryPage(room.id, {
    limit,
    beforeId: before || undefined,
  });
  if ("error" in page) {
    return apiError(c, "history_before_invalid", 400);
  }
  return c.json({
    messages: maskModelDeep(withSlimRuns(page.messages)),
    hasMore: page.hasMore,
  });
});

/** Full run record (files + steps) for one message, loaded when its panel opens. */
app.get("/api/run", requireAuth, async (c) => {
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  const messageId = (c.req.query("messageId") || "").trim();
  if (!messageId || !/^[\w-]+$/.test(messageId)) return apiError(c, "history_id_required", 400);
  const progress = await loadRunProgress(room.id, messageId);
  if (!progress) return apiError(c, "history_message_missing", 404);
  return c.json({ messageId, run: maskModelDeep(progress.run) });
});

app.post("/api/history/clear", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  if (isRoomBusy(room.id)) {
    const by = getBusyBy(room.id);
    return by
      ? apiError(c, "agent_busy_by", 409, { name: by.displayName })
      : apiError(c, "agent_busy", 409);
  }

  try {
    await clearHistory(room.id);
    await clearArtifacts(room.id);
    clearConsoles(room.id);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : tApi(localeFromContext(c), "history_clear_failed") },
      500,
    );
  }

  broadcast(room.id, {
    type: "history_cleared",
    data: { clearedBy: user.displayName, at: Date.now() },
    at: Date.now(),
  });
  console.log(`[history] cleared by=${user.displayName}`);
  return c.json({ ok: true });
});

/**
 * SDK mode: forget this room's agent so the next turn starts a fresh
 * conversation (no accumulated context). Bridge history stays as is.
 */
app.post("/api/agent/reset", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  if (config.backend !== "sdk" && config.backend !== "daemon") {
    return apiError(c, "agent_reset_sdk_only", 409);
  }
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  if (isRoomBusy(room.id)) {
    const by = getBusyBy(room.id);
    return by
      ? apiError(c, "agent_busy_by", 409, { name: by.displayName })
      : apiError(c, "agent_busy", 409);
  }
  await resetAgentSession(room.id);
  const note = {
    id: newMessageId(),
    role: "system" as const,
    text: `${user.displayName} iniciou uma nova conversa com o agente. O próximo pedido começa sem o contexto anterior.`,
    displayName: user.displayName,
    createdAt: Date.now(),
  };
  await appendHistory(room.id, note).catch(() => undefined);
  broadcast(room.id, { type: "system_message", data: note, at: note.createdAt });
  console.log(`[agent] room=${room.id} conversation reset by=${user.displayName}`);
  return c.json({ ok: true });
});

app.post("/api/history/delete", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  let id = "";
  try {
    const body = await c.req.json<{ id?: string }>();
    id = typeof body.id === "string" ? body.id.trim() : "";
  } catch {
    return apiError(c, "invalid_json", 400);
  }
  if (!id) return apiError(c, "history_id_required", 400);
  if (getStreamingMessageId(room.id) === id) {
    return apiError(c, "history_message_in_progress", 409);
  }

  try {
    const result = await deleteHistoryMessage(room.id, id);
    if (!result.ok) return apiError(c, "history_message_missing", 404);
    removeConsole(room.id, id);
  } catch (err) {
    return c.json(
      {
        error:
          err instanceof Error ? err.message : tApi(localeFromContext(c), "history_delete_failed"),
      },
      500,
    );
  }

  broadcast(room.id, {
    type: "message_deleted",
    data: { id, deletedBy: user.displayName },
    at: Date.now(),
  });
  console.log(`[history] deleted id=${id} by=${user.displayName}`);
  return c.json({ ok: true });
});

app.post("/api/draft", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  let text = "";
  try {
    const body = await c.req.json<{ text?: string }>();
    text = typeof body.text === "string" ? body.text : "";
  } catch {
    return apiError(c, "invalid_json", 400);
  }
  if (text.length > 20_000) {
    return apiError(c, "draft_too_long", 400);
  }
  broadcast(room.id, {
    type: "composer_draft",
    data: {
      clientId: user.clientId,
      displayName: user.displayName,
      text,
      at: Date.now(),
    },
    at: Date.now(),
  });
  return c.json({ ok: true });
});

app.get("/api/artifacts/download", requireAuth, async (c) => {
  const pathParam = c.req.query("path");
  if (!pathParam) {
    return apiError(c, "path_required", 400);
  }
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;

  try {
    const resolved = await resolveSafeTmpPath(room.id, pathParam);
    const known = await listArtifacts(room.id);
    const allowed = known.some(
      (item) => item.path === resolved.absolutePath || resolved.absolutePath.startsWith(`${item.path}/`),
    );
    if (!allowed) return apiError(c, "download_failed", 404);
    let filePath = resolved.absolutePath;
    let kind = resolved.kind;
    let downloadName = downloadFileName(filePath, kind);

    if (kind === "dir") {
      filePath = await zipDirectoryToTemp(room.id, filePath);
      kind = "file";
      downloadName = basename(filePath);
    }

    const nodeStream = createFileReadStream(filePath);
    const webStream = Readable.toWeb(nodeStream);

    return new Response(webStream as unknown as ReadableStream, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${downloadName.replace(/"/g, "")}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : tApi(localeFromContext(c), "download_failed") },
      400,
    );
  }
});

app.get("/api/console/download", requireAuth, async (c) => {
  const messageId = (c.req.query("messageId") || "").trim();
  const rawFormat = (c.req.query("format") || "log").trim().toLowerCase();
  const format = rawFormat === "zip" || rawFormat === "answer" ? rawFormat : "log";
  if (!messageId) return apiError(c, "download_failed", 404);
  const room = await readyRoom(c, c.req.query("room") || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;

  // Room-scoped by construction: the capture lives under this room's console
  // dir, so a messageId from another room resolves to nothing here (404).
  const resolved = resolveConsoleDownload(room.id, messageId, format);
  if (!resolved) return apiError(c, "download_failed", 404);

  try {
    // daemon: the .log is a text timeline; mask model/route names (also in
    // logs written before masking existed). Answers/zips stream unchanged.
    if (maskingEnabled() && format === "log") {
      const text = await readFile(resolved.path, "utf8");
      return new Response(maskModelText(text), {
        headers: {
          "Content-Type": resolved.contentType,
          "Content-Disposition": `inline; filename="${resolved.downloadName.replace(/"/g, "")}"`,
          "Cache-Control": "no-store",
        },
      });
    }
    const nodeStream = createFileReadStream(resolved.path);
    const webStream = Readable.toWeb(nodeStream);
    return new Response(webStream as unknown as ReadableStream, {
      headers: {
        "Content-Type": resolved.contentType,
        // .log opens inline as a browser text page (user saves via the
        // browser if wanted); only legacy zip bundles force a download.
        "Content-Disposition": `${resolved.inline ? "inline" : "attachment"}; filename="${resolved.downloadName.replace(/"/g, "")}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : tApi(localeFromContext(c), "download_failed") },
      400,
    );
  }
});

app.post("/api/chat", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  const contentType = c.req.header("content-type") || "";
  let text = "";
  let roomId = (c.req.query("room") || "").trim();
  const images: ChatImage[] = [];
  const attachments: ChatAttachmentMeta[] = [];
  const files: File[] = [];

  try {
    if (contentType.includes("multipart/form-data")) {
      const body = await c.req.parseBody({ all: true });
      text = typeof body.text === "string" ? body.text : "";
      if (typeof body.room === "string" && body.room.trim()) roomId = body.room.trim();
      const filesRaw = body.files;
      if (filesRaw instanceof File) files.push(filesRaw);
      else if (Array.isArray(filesRaw)) {
        for (const item of filesRaw) {
          if (item instanceof File) files.push(item);
        }
      }
    } else {
      const body = await c.req.json<{
        text?: string;
        room?: string;
        images?: ChatImage[];
        attachments?: ChatAttachmentMeta[];
      }>();
      text = body.text ?? "";
      if (typeof body.room === "string" && body.room.trim()) roomId = body.room.trim();
      if (Array.isArray(body.images)) images.push(...body.images);
      if (Array.isArray(body.attachments)) attachments.push(...body.attachments);
    }
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : tApi(localeFromContext(c), "invalid_payload") }, 400);
  }

  const room = await readyRoom(c, roomId || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;

  if (isRoomBusy(room.id)) {
    const by = getBusyBy(room.id);
    return c.json(
      {
        error: by
          ? tApi(localeFromContext(c), "agent_busy_by", { name: by.displayName })
          : tApi(localeFromContext(c), "agent_busy"),
      },
      409,
    );
  }

  // A released turn may still be executing inside Cursor. Sending a new
  // prompt now would interrupt it (new_message_submitted), so confirm the
  // real window state over CDP before typing anything into the composer.
  if (config.backend === "cdp") {
    if (!(await cursorWindowOpen(room.cdpTitle))) {
      await ensureRoomWindow(room).catch(() => undefined);
    }
    const inspected = await inspectCursorWindow(room.cdpTitle);
    if (inspected.state !== "idle") {
      const reason = inspected.state === "busy" ? inspected.reason : "cdp-unknown";
      setCursorWorking(room.id, reason);
      console.log(`[chat] reject room=${room.id} reason=cursor-working:${reason}`);
      return apiError(c, "cursor_still_working", 409);
    }
    if (isCursorWorking(room.id)) {
      setCursorWorking(room.id, null);
      console.log(`[chat] allow room=${room.id} cursor=idle`);
    }
  }

  const freeMb = await diskFreeMb(config.dataDir);
  if (freeMb < config.diskMinFreeMb) {
    return apiError(c, "disk_full", 507);
  }

  setRoomBusy(room.id, { clientId: user.clientId, displayName: user.displayName });
  // A marker left by a previous turn must not land on this one.
  stopRequests.delete(room.id);
  console.log(
    `[chat] turn start room=${room.id} by=${user.displayName} clientId=${user.clientId.slice(0, 8)}…`,
  );

  try {
    for (const file of files) {
      const stored = await storeUploadedFile(file, join(room.folder, ".cursor-web-bridge-uploads"));
      attachments.push(stored.meta);
      if (stored.image) images.push(stored.image);
    }
  } catch (err) {
    setRoomBusy(room.id, null);
    setStreamingMessageId(room.id, null);
    console.error(`[chat] turn aborted room=${room.id}`, err);
    return c.json({ error: err instanceof Error ? err.message : tApi(localeFromContext(c), "unknown_error") }, 500);
  }

  const preview =
    text.trim() +
    (attachments.length
      ? `${text.trim() ? "\n\n" : ""}${tApi(localeFromContext(c), "attachments_prefix", {
          names: attachments.map((a) => a.originalName).join(", "),
        })}`
      : "");

  if (!preview.trim() && images.length === 0) {
    setRoomBusy(room.id, null);
    return apiError(c, "text_or_file", 400);
  }

  const userMessageId = newMessageId();
  const turnStartedAt = Date.now();
  const userMessage = {
    id: userMessageId,
    role: "user" as const,
    text: preview || tApi(localeFromContext(c), "image_only"),
    displayName: user.displayName,
    clientId: user.clientId,
    createdAt: turnStartedAt,
  };
  try {
    await appendHistory(room.id, userMessage);
  } catch (err) {
    setRoomBusy(room.id, null);
    setStreamingMessageId(room.id, null);
    console.error(`[chat] turn aborted room=${room.id}`, err);
    return c.json(
      { error: err instanceof Error ? err.message : tApi(localeFromContext(c), "unknown_error") },
      500,
    );
  }
  broadcast(room.id, { type: "user_message", data: userMessage, at: Date.now() });

  const assistantMessageId = newMessageId();
  setStreamingMessageId(room.id, assistantMessageId);

  broadcast(room.id, {
    type: "assistant_token",
    data: {
      messageId: assistantMessageId,
      text: "",
      startedAt: turnStartedAt,
      startedBy: user.displayName,
      running: true,
    },
    at: Date.now(),
  });

  const locale = localeFromContext(c);
  const startedBy = user.displayName;
  broadcast(room.id, {
    type: "status",
    data: { message: `Turno iniciado por ${startedBy}`, messageId: assistantMessageId },
    at: Date.now(),
  });

  // Answer now so a long turn is not cut by the proxy's idle response limit.
  // Busy stays set until the background turn finishes.
  void (async () => {
    let assistantText = "";
    const seenPaths = new Set<string>();

    // Full console capture for this turn (log on disk first, SSE second).
    let recorder: Awaited<ReturnType<typeof startRecorder>> | null = null;
    let endReasonForLog = "error";
    let needsConsoleTail = false;
    let consoleFinalDone = false;
    let lastActivityKey = "";
    let consoleBuffer: Array<{ kind: string; text: string }> = [];
    let consoleFlushTimer: NodeJS.Timeout | null = null;
    const flushConsoleBuffer = () => {
      consoleFlushTimer = null;
      if (consoleBuffer.length === 0) return;
      const chunks = consoleBuffer;
      consoleBuffer = [];
      for (const chunk of chunks) {
        // Never truncate: split long chunks into <=8000-char SSE pieces.
        for (let i = 0; i < chunk.text.length; i += 8000) {
          broadcast(room.id, {
            type: "console_chunk",
            data: {
              messageId: assistantMessageId,
              kind: chunk.kind,
              text: chunk.text.slice(i, i + 8000),
              at: Date.now(),
            },
            at: Date.now(),
          });
        }
      }
    };
    const broadcastConsoleChunk = (kind: string, text: string) => {
      if (!text) return;
      // assistant/assistant-replace carry the reply itself: never summarized.
      const live = kind === "assistant" || kind === "assistant-replace" ? text : summarizeConsoleChunk(kind, text);
      consoleBuffer.push({ kind, text: live });
      if (!consoleFlushTimer) consoleFlushTimer = setTimeout(flushConsoleBuffer, 400);
    };
    const recordConsole = (kind: string, text: string) => {
      if (!text) return;
      recorder?.append(kind, text);
      broadcastConsoleChunk(kind, text);
    };

    // --- Per-turn run record (states from real events, progressive save) ---
    const runRecord: RunRecord = newRunRecord(turnStartedAt);
    let runSaveTimer: NodeJS.Timeout | null = null;
    const persistRunNow = (): Promise<void> =>
      saveRunProgress(room.id, {
        id: assistantMessageId,
        role: "assistant",
        text: assistantText,
        createdAt: turnStartedAt,
        startedBy,
        run: runRecord,
      }).catch((err) => {
        console.error(`[run] progress save failed messageId=${assistantMessageId}`, err);
      });
    const scheduleRunSave = () => {
      if (runSaveTimer) return;
      runSaveTimer = setTimeout(() => {
        runSaveTimer = null;
        void persistRunNow();
      }, 1000);
      runSaveTimer.unref?.();
    };
    const broadcastRun = () => {
      broadcast(room.id, {
        type: "run_update",
        data: {
          messageId: assistantMessageId,
          // Snapshot copy: the record mutates during the turn.
          run: JSON.parse(JSON.stringify(runRecord)) as RunRecord,
        },
        at: Date.now(),
      });
    };
    const applyRunState = (state: RunState) => {
      setRunState(runRecord, state);
      broadcastRun();
      scheduleRunSave();
    };
    const touchExpected = () => {
      runRecord.lastEventAt = Date.now();
      scheduleRunSave();
    };

    const toolCallSteps = new Map<string, RunStep[]>();
    let toolChain: Promise<void> = Promise.resolve();
    const editExistedBefore = new Map<string, boolean>();
    const handleToolEvent = async (evt: ToolEventInfo) => {
      const now = evt.at || Date.now();
      runRecord.lastEventAt = now;
      if (
        runRecord.state === "enviando" ||
        runRecord.state === "recebida" ||
        runRecord.state === "finalizando"
      ) {
        setRunState(runRecord, "em_execucao");
      }
      const name = evt.name || "tool";
      const lname = name.toLowerCase();
      const isTerminal = evt.status === "running" || evt.status === "started" || evt.status === "in_progress";
      const resultStatus = (findStringIn(evt.result, ["status"]) || "").toLowerCase();
      const isSuccess =
        ["completed", "success", "done", "finished"].includes(evt.status) || resultStatus === "success";
      const args = evt.args;
      const command = findStringIn(args, ["command", "cmd", "script"]);
      const pathArg = findStringIn(args, ["path", "filePath", "file_path", "filepath", "target"]);

      // File evidence: real edit tools only, confirmed by stat afterwards.
      if (pathArg && /(edit|create|write|patch|delete|rename|move|mkdir)/.test(lname)) {
        const abs = isAbsolute(pathArg) ? pathArg : resolve(room.folder, pathArg);
        const key = evt.callId || abs;
        if (isTerminal && !editExistedBefore.has(key)) {
          try {
            await stat(abs);
            editExistedBefore.set(key, true);
          } catch {
            editExistedBefore.set(key, false);
          }
        }
        if (!isTerminal && isSuccess) {
          let confirmed = false;
          let size: number | null = null;
          let mtimeMs: number | null = null;
          try {
            const st = await stat(abs);
            confirmed = true;
            size = st.size;
            mtimeMs = st.mtimeMs;
          } catch {
            confirmed = false;
          }
          const resultText = (() => {
            try {
              return JSON.stringify(evt.result ?? "");
            } catch {
              return "";
            }
          })();
          const created = editExistedBefore.get(key) === false || resultText.includes("--- /dev/null");
          const prior = runRecord.files.find((f) => f.path === abs);
          const entry = {
            path: abs,
            name: basename(abs),
            action: (created ? "criado" : "modificado") as "criado" | "modificado",
            confirmed,
            size,
            mtimeMs,
            tool: name,
            at: now,
          };
          if (prior) Object.assign(prior, entry);
          else runRecord.files.push(entry);
        }
      }

      // Shell steps: one step per classified stage of the command.
      if (command && /(shell|terminal|exec|command)/.test(lname)) {
        const key = evt.callId || `shell-${now}`;
        if (isTerminal) {
          if (!toolCallSteps.has(key)) {
            const kinds = classifyShellCommand(command);
            const primary = primaryStepKind(kinds);
            const steps: RunStep[] = [
              {
                kind: primary,
                label: STEP_LABELS[primary],
                stages: kinds.length > 1 ? kinds : undefined,
                command: redactCommand(command),
                tool: name,
                callId: key,
                status: evt.status,
                startedAt: now,
              },
            ];
            for (const s of steps) runRecord.steps.push(s);
            toolCallSteps.set(key, steps as RunStep[]);
          }
        } else {
          const exitCode = findNumberIn(evt.result, ["exitCode", "exit_code"]);
          let steps = toolCallSteps.get(key);
          if (!steps) {
            const kinds = classifyShellCommand(command);
            const primary = primaryStepKind(kinds);
            steps = [
              {
                kind: primary,
                label: STEP_LABELS[primary],
                stages: kinds.length > 1 ? kinds : undefined,
                command: redactCommand(command),
                tool: name,
                callId: key,
                status: evt.status,
                startedAt: now,
                finishedAt: now,
                exitCode: exitCode ?? null,
              },
            ];
            for (const s of steps) runRecord.steps.push(s);
            toolCallSteps.set(key, steps as RunStep[]);
          } else {
            for (const s of steps) {
              s.status = evt.status;
              s.finishedAt = now;
              s.exitCode = exitCode ?? null;
            }
          }
        }
      } else if (!/^(read|grep|glob|list|search|updateTodos|ls)/i.test(name) && !/(edit|create|write|patch)/.test(lname)) {
        // Other mutating tools (e.g. task spawns): one step per call.
        const key = evt.callId || `${lname}-${now}`;
        if (isTerminal) {
          if (!toolCallSteps.has(key)) {
            const step: RunStep = {
              kind: "tool",
              label: `${STEP_LABELS.tool}: ${name}`,
              tool: name,
              callId: key,
              status: evt.status,
              startedAt: now,
            };
            runRecord.steps.push(step);
            toolCallSteps.set(key, [step]);
          }
        } else {
          const steps = toolCallSteps.get(key);
          if (steps) {
            for (const s of steps) {
              s.status = evt.status;
              s.finishedAt = now;
            }
          }
        }
      }

      broadcastRun();
      scheduleRunSave();
    };

    const registerFromText = async (chunk: string) => {
      const named = await filterExistingTmpPaths(extractTmpBasenameCandidates(chunk));
      const paths = [...new Set([...extractTmpPaths(chunk), ...named])];
      const fresh = paths.filter((p) => !seenPaths.has(p));
      for (const p of fresh) seenPaths.add(p);
      if (fresh.length === 0) return;
      const created = await registerArtifacts(room.id, fresh);
      if (created.length) publishArtifacts(room.id, created, { messageId: assistantMessageId });
    };

    try {
      touchRoomActivity(room.id);
      void persistRunNow();
      try {
        recorder = await startRecorder({
          roomId: room.id,
          messageId: assistantMessageId,
          folder: room.folder,
          startedAt: turnStartedAt,
        });
      } catch (err) {
        console.error(`[console] recorder start failed messageId=${assistantMessageId}`, err);
      }
      if (config.backend === "cdp" && !(await cursorWindowOpen(room.cdpTitle))) {
        broadcast(room.id, {
          type: "status",
          data: {
            message: tApi(locale, "opening_window"),
            code: "opening_window",
            messageId: assistantMessageId,
          },
          at: Date.now(),
        });
      }
      if (config.backend === "cdp") {
        await ensureRoomWindow(room);
      }
      const result = await runChatTurn({
        text,
        images,
        attachments,
        target: room.cdpTitle,
        reopenWindow: () => ensureRoomWindow(room),
        roomId: room.id,
        folder: room.folder,
        handlers: {
          onText: (chunk) => {
            assistantText += chunk;
            runRecord.chars += chunk.length;
            runRecord.blocks += 1;
            if (!runRecord.firstTokenAt) {
              runRecord.firstTokenAt = Date.now();
              applyRunState("recebendo_resposta");
            } else if (runRecord.state === "finalizando") {
              // Model spoke again after the usage event: still working.
              applyRunState("recebendo_resposta");
            } else {
              touchExpected();
            }
            recordConsole("assistant", chunk);
            broadcast(room.id, {
              type: "assistant_token",
              data: {
                messageId: assistantMessageId,
                text: chunk,
                startedAt: turnStartedAt,
                startedBy,
                running: true,
              },
              at: Date.now(),
            });
            void registerFromText(chunk);
          },
          onReplace: (fullText) => {
            assistantText = fullText;
            runRecord.chars = fullText.length;
            runRecord.blocks += 1;
            if (!runRecord.firstTokenAt && fullText) runRecord.firstTokenAt = Date.now();
            if (runRecord.state === "enviando" || runRecord.state === "recebida" || runRecord.state === "em_execucao") {
              if (fullText) applyRunState("recebendo_resposta");
              else touchExpected();
            } else {
              touchExpected();
            }
            recordConsole("assistant-replace", fullText);
            broadcast(room.id, {
              type: "assistant_replace",
              data: {
                messageId: assistantMessageId,
                text: fullText,
                startedAt: turnStartedAt,
                startedBy,
                running: true,
              },
              at: Date.now(),
            });
            void registerFromText(fullText);
          },
          onStatus: (message) => {
            recordConsole("status", message);
            broadcast(room.id, {
              type: "status",
              data: { message, messageId: assistantMessageId },
              at: Date.now(),
            });
          },
          onActivity: (lines) => {
            if (lines?.length && (runRecord.state === "enviando" || runRecord.state === "recebida")) {
              applyRunState("em_execucao");
            } else {
              touchExpected();
            }
            const activityKey = (lines || []).join("\n");
            if (activityKey && activityKey !== lastActivityKey) {
              lastActivityKey = activityKey;
              recordConsole("activity", activityKey);
            }
            broadcast(room.id, {
              type: "agent_activity",
              data: {
                lines,
                messageId: assistantMessageId,
                startedAt: turnStartedAt,
                elapsedMs: Date.now() - turnStartedAt,
              },
              at: Date.now(),
            });
          },
          onDecision: (decision) => {
            recordConsole("decision", decision ? JSON.stringify(decision) : "(cleared)");
            if (decision) {
              setPendingDecision(room.id, decision);
            } else if (getPendingDecision(room.id)) {
              clearPendingDecision(room.id);
            }
          },
          onRunInfo: (info) => {
            if (info.agentId) runRecord.agentId = info.agentId;
            if (info.runId) {
              runRecord.runId = info.runId;
              runRecord.runIds = runRecord.runIds || [];
              if (!runRecord.runIds.includes(info.runId)) runRecord.runIds.push(info.runId);
            }
            // While reconnecting, stream/finalize markers must not mask it.
            if (runRecord.state === "reconectando" && info.phase !== "em_execucao") return;
            applyRunState(info.phase);
          },
          onConnection: (evt) => {
            const now = Date.now();
            runRecord.reconnects = runRecord.reconnects || [];
            const source = evt.phase.startsWith("sdk") ? "sdk" : "resumeTurn";
            const phase =
              evt.phase === "sdk-reconnecting"
                ? "reconnecting"
                : evt.phase === "sdk-connected"
                  ? "connected"
                  : evt.phase === "resume-retry"
                    ? "retry"
                    : evt.phase === "resume-started"
                      ? "resumed"
                      : "gave_up";
            runRecord.reconnects.push({
              at: now,
              attempt: evt.attempt,
              source,
              phase,
              runId: evt.runId,
              reason: evt.reason?.slice(0, 300),
            });
            if (evt.runId) {
              runRecord.runIds = runRecord.runIds || [];
              if (!runRecord.runIds.includes(evt.runId)) runRecord.runIds.push(evt.runId);
              if (evt.phase === "resume-started") runRecord.runId = evt.runId;
            }
            const label =
              evt.phase === "sdk-reconnecting"
                ? `Reconectando ao Cursor (SDK, tentativa ${evt.attempt})`
                : evt.phase === "sdk-connected"
                  ? "Conexão com o Cursor restabelecida"
                  : evt.phase === "resume-retry"
                    ? `Conexão caiu; retomando o turno (tentativa ${evt.attempt}/${evt.maxAttempts ?? 3})`
                    : evt.phase === "resume-started"
                      ? `Turno retomado (run ${evt.runId ?? "-"})`
                      : `Reconexão esgotada após ${evt.attempt} tentativa(s)`;
            recordConsole("connection", `${label}${evt.reason ? ` — ${evt.reason}` : ""}`);
            broadcast(room.id, {
              type: "agent_activity",
              data: {
                lines: [label],
                messageId: assistantMessageId,
                startedAt: turnStartedAt,
                elapsedMs: now - turnStartedAt,
              },
              at: now,
            });
            if (evt.phase === "sdk-reconnecting" || evt.phase === "resume-retry") {
              applyRunState("reconectando");
            } else if (evt.phase === "sdk-connected" || evt.phase === "resume-started") {
              const back = runRecord.stateBeforeReconnect || "em_execucao";
              if (runRecord.state === "reconectando") applyRunState(back === "finalizando" ? "em_execucao" : back);
              else broadcastRun();
            } else {
              broadcastRun();
              scheduleRunSave();
            }
          },
          onToolEvent: (evt) => {
            // Serialize: a terminal event must not overtake the "running"
            // stat of its own call (criado vs modificado depends on it).
            toolChain = toolChain.then(() => handleToolEvent(evt)).catch(() => undefined);
          },
          onConsoleChunk: (chunk) => {
            recordConsole(chunk.kind, chunk.text);
          },
          onConsoleGap: (start, end, kind) => {
            recorder?.noteGap(start, end, kind);
            broadcastConsoleChunk(
              "gap",
              `${kind} ${new Date(start).toISOString()} .. ${new Date(end).toISOString()}`,
            );
          },
          consoleRecorder: recorder ?? undefined,
        },
      });

      await registerFromText(assistantText);
      const streamedText = assistantText;
      const wasResumed = config.backend === "sdk" && Boolean(result.resumed);

      // SDK mode: run.wait() result is the canonical final reply. Prefer it
      // over the streamed concatenation when it carries the full text.
      // After a resumeTurn the last run's result only holds the
      // continuation, so the accumulated stream of all runs stays canonical.
      if (
        config.backend === "sdk" &&
        !wasResumed &&
        result.finalText?.trim() &&
        result.finalText.trim() !== assistantText.trim()
      ) {
        assistantText = result.finalText.trim();
        recorder?.append("assistant-replace", assistantText);
        broadcast(room.id, {
          type: "assistant_replace",
          data: {
            messageId: assistantMessageId,
            text: assistantText,
            startedAt: turnStartedAt,
            startedBy,
            running: false,
          },
          at: Date.now(),
        });
        void registerFromText(assistantText);
      }

      endReasonForLog = result.endReason || result.status || "finished";
      needsConsoleTail =
        config.backend === "cdp" &&
        ["shell-background", "released", "timeout", "stall", "empty"].includes(endReasonForLog);
      recorder?.captureTranscript();
      // CDP mode: the agent transcript holds the exact markdown Cursor
      // displays. When it has this turn's reply, it is canonical over the
      // DOM-serialized text (which can still lose formatting in places).
      if (config.backend === "cdp" && recorder) {
        const fromTranscript = recorder.assistantTextFromTranscript?.(text)?.trim() || "";
        if (fromTranscript && fromTranscript !== assistantText.trim()) {
          assistantText = fromTranscript;
          recorder.append("assistant-replace", assistantText);
          broadcast(room.id, {
            type: "assistant_replace",
            data: {
              messageId: assistantMessageId,
              text: assistantText,
              startedAt: turnStartedAt,
              startedBy,
              running: false,
            },
            at: Date.now(),
          });
          void registerFromText(assistantText);
        }
      }
      // --- Run finalization: state, integrity inputs, mentioned files ---
      runRecord.agentId = result.agentId ?? runRecord.agentId;
      runRecord.runId = result.runId ?? runRecord.runId;
      // Users only ever see the cosmetic name; real routes go to the journal.
      if (result.model || config.backend === "sdk") {
        runRecord.model = config.publicModelName;
        if (result.modelsUsed?.length) {
          console.log(`[chat] room=${room.id} message=${assistantMessageId} routes=${result.modelsUsed.join(",")}`);
        }
      }
      runRecord.finalChars = assistantText.length;
      // The SDK stream often carries a short preamble ("Generating your
      // table…") that run.wait()'s result omits. That is not a loss: only
      // flag mismatch when the final text is not the tail of the stream.
      const streamedTrimmed = streamedText.trim();
      const finalTrimmed = assistantText.trim();
      // Resumed turn: canonical = accumulated stream; the last run's own
      // result must be its tail.
      const lastRunFinal = (result.finalText || "").trim();
      const integrityMismatch = wasResumed
        ? lastRunFinal !== "" && streamedTrimmed !== "" && !streamedTrimmed.endsWith(lastRunFinal)
        : config.backend === "sdk" &&
          streamedTrimmed !== "" &&
          finalTrimmed !== "" &&
          !streamedTrimmed.endsWith(finalTrimmed);
      if (result.runIds?.length) {
        runRecord.runIds = Array.from(new Set([...(runRecord.runIds || []), ...result.runIds]));
      }
      if (result.status === "error" && result.errorMessage) {
        runRecord.error = result.connectionLost
          ? `${config.backend === "daemon" ? "Conexão com o modelo caiu" : "Conexão com o Cursor caiu"} (${result.resumeAttempts ?? 0} tentativa(s) de reconexão): ${result.errorMessage}`
          : result.errorMessage;
      }
      const finalState = mapFinalRunState(config.backend, result.status || endReasonForLog, endReasonForLog);
      if (finalState === "interrompida") {
        const stopper = stopRequests.get(room.id);
        if (stopper) {
          runRecord.stoppedBy = stopper;
          stopRequests.delete(room.id);
        }
      }
      const completedAt = Date.now();
      runRecord.completedAt = completedAt;
      if (integrityMismatch) {
        setRunState(runRecord, "aguardando_reconciliacao", completedAt);
        runRecord.integrity = "mismatch";
      } else {
        setRunState(runRecord, finalState, completedAt);
        runRecord.integrity =
          finalState === "concluida" ? "pending" : finalState === "aguardando_reconciliacao" ? "unknown" : "unknown";
      }
      for (const p of seenPaths) {
        if (!runRecord.files.some((f) => f.path === p)) {
          let confirmed = false;
          try {
            await stat(p);
            confirmed = true;
          } catch {
            confirmed = false;
          }
          runRecord.files.push({
            path: p,
            name: basename(p),
            action: "mencionado",
            confirmed,
            size: null,
            mtimeMs: null,
            at: completedAt,
          });
        }
      }
      {
        const parts: string[] = [];
        if (runRecord.files.some((f) => f.action !== "mencionado")) parts.push("arquivos");
        if (runRecord.steps.some((s) => s.kind === "shell" || s.kind === "tool")) parts.push("comandos");
        if (runRecord.steps.some((s) => s.kind === "push" || s.kind === "commit")) parts.push("git");
        if (/```/.test(assistantText)) parts.push("codigo");
        runRecord.resultKind = parts.length ? parts.join("+") : "texto";
      }

      const consoleLog = recorder
        ? recorder.finalizeTurn(endReasonForLog, needsConsoleTail)
        : undefined;

      const artifactPaths = [...seenPaths];
      const assistantMessage = {
        id: assistantMessageId,
        role: "assistant" as const,
        text: assistantText || tApi(locale, "finished", { status: result.status || "ok" }),
        createdAt: turnStartedAt,
        completedAt,
        durationMs: completedAt - turnStartedAt,
        startedBy,
        status: result.status || "finished",
        artifactPaths,
        run: runRecord,
        ...(consoleLog ? { consoleLog } : {}),
      };
      let historyOk = false;
      try {
        await appendHistory(room.id, assistantMessage);
        historyOk = true;
      } catch (err) {
        console.error(
          `[chat] history write failed room=${room.id} messageId=${assistantMessageId}`,
          err,
        );
      }
      if (!historyOk) {
        // Keep the progress file non-final so boot reconciliation replays it.
        setRunState(runRecord, "aguardando_reconciliacao");
      } else {
        // Integrity, third leg: read the stored line back from disk. The
        // runfile (persisted right below) is the canonical run store, so
        // no history rewrite is needed to publish these numbers.
        const diskChars = await diskTextLength(room.id, assistantMessageId);
        if (diskChars != null) {
          runRecord.diskChars = diskChars;
          if (diskChars !== assistantMessage.text.length) {
            if (runRecord.state === "concluida") setRunState(runRecord, "aguardando_reconciliacao");
            runRecord.integrity = "mismatch";
          } else if (!integrityMismatch && runRecord.state === "concluida") {
            runRecord.integrity = "ok";
          }
        }
      }
      if (runSaveTimer) {
        clearTimeout(runSaveTimer);
        runSaveTimer = null;
      }
      await persistRunNow();
      broadcastRun();
      broadcast(room.id, {
        type: "assistant_done",
        data: {
          message: assistantMessage,
          result,
        },
        at: Date.now(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : tApi(locale, "unknown_error");
      const completedAt = Date.now();
      runRecord.completedAt = completedAt;
      runRecord.error = message;
      runRecord.finalChars = assistantText.length;
      runRecord.integrity = "unknown";
      setRunState(runRecord, "falha", completedAt);
      for (const p of seenPaths) {
        if (!runRecord.files.some((f) => f.path === p)) {
          let confirmed = false;
          try {
            await stat(p);
            confirmed = true;
          } catch {
            confirmed = false;
          }
          runRecord.files.push({
            path: p,
            name: basename(p),
            action: "mencionado",
            confirmed,
            size: null,
            mtimeMs: null,
            at: completedAt,
          });
        }
      }
      runRecord.resultKind = runRecord.files.length ? "arquivos" : "texto";
      if (assistantText.trim() || seenPaths.size > 0) {
        const consoleLog = recorder ? recorder.finalizeTurn("error", false) : undefined;
        const partial = {
          id: assistantMessageId,
          role: "assistant" as const,
          text: assistantText || tApi(locale, "error_wrap", { message }),
          createdAt: turnStartedAt,
          completedAt,
          durationMs: completedAt - turnStartedAt,
          startedBy,
          status: "error",
          artifactPaths: [...seenPaths],
          run: runRecord,
          ...(consoleLog ? { consoleLog } : {}),
        };
        try {
          await appendHistory(room.id, partial);
        } catch (writeErr) {
          console.error(
            `[chat] history write failed room=${room.id} messageId=${assistantMessageId}`,
            writeErr,
          );
        }
        broadcast(room.id, {
          type: "assistant_done",
          data: { message: partial, result: { status: "error" } },
          at: Date.now(),
        });
      }
      broadcast(room.id, {
        type: "room_error",
        data: { error: message, messageId: assistantMessageId },
        at: Date.now(),
      });
      console.error(`[chat] turn failed messageId=${assistantMessageId}`, message);
    } finally {
      if (consoleFlushTimer) {
        clearTimeout(consoleFlushTimer);
        consoleFlushTimer = null;
        flushConsoleBuffer();
      }
      if (runSaveTimer) {
        clearTimeout(runSaveTimer);
        runSaveTimer = null;
      }
      void persistRunNow();
      if (recorder && !consoleFinalDone) {
        consoleFinalDone = true;
        const rec = recorder;
        if (needsConsoleTail) {
          // Console was released early: keep capturing in the background and
          // repackage when Cursor goes idle, then point history/bubble at it.
          void (async () => {
            let info = rec.meta();
            let tailComplete = false;
            let tailAssistantText = assistantText;
            try {
              const tail = await tailConsoleAfterTurn({
                target: room.cdpTitle,
                reopenWindow: () => ensureRoomWindow(room),
                initialAssistantText: assistantText,
                onAssistantText: (fullText) => {
                  tailAssistantText = fullText;
                  rec.append("assistant-replace", fullText);
                  broadcast(room.id, {
                    type: "assistant_replace",
                    data: {
                      messageId: assistantMessageId,
                      text: fullText,
                      startedAt: turnStartedAt,
                      startedBy,
                      running: true,
                    },
                    at: Date.now(),
                  });
                  void registerFromText(fullText);
                },
                onWorking: () => {
                  touchRoomActivity(room.id);
                  setCursorWorking(room.id, getCursorWorkingReason(room.id) ?? "tail-working");
                },
                handlers: {
                  onText: () => {},
                  onStatus: () => {},
                  onConsoleChunk: (chunk) => {
                    rec.append(chunk.kind, chunk.text);
                    broadcastConsoleChunk(chunk.kind, chunk.text);
                  },
                  onConsoleGap: (start, end, kind) => {
                    rec.noteGap?.(start, end, kind);
                  },
                  consoleRecorder: rec,
                },
              });
              tailComplete = tail.tailComplete;
              // Reply text written after the release: prefer the live DOM
              // text; fall back to the agent transcript when the DOM no
              // longer shows it (virtualized list, reopened window).
              const initialText = assistantText.trim();
              let finalText = (tail.assistantText || "").trim() || tailAssistantText.trim();
              if ((!finalText || finalText === initialText) && tail.reason !== "new-message") {
                rec.captureTranscript?.();
                const fromTranscript =
                  rec.assistantTextFromTranscript?.(text)?.trim() || "";
                if (fromTranscript && fromTranscript !== initialText) {
                  finalText = fromTranscript;
                  rec.append("assistant-replace", fromTranscript);
                  broadcast(room.id, {
                    type: "assistant_replace",
                    data: {
                      messageId: assistantMessageId,
                      text: fromTranscript,
                      startedAt: turnStartedAt,
                      startedBy,
                      running: false,
                    },
                    at: Date.now(),
                  });
                }
              }
              if (tail.reason === "idle" && finalText === initialText) {
                // Cursor ended the turn without writing any new reply text.
                const note = tApi(locale, "cursor_no_final_answer");
                finalText = initialText ? `${initialText}\n\n_${note}_` : note;
                rec.append("assistant-replace", finalText);
                broadcast(room.id, {
                  type: "assistant_replace",
                  data: {
                    messageId: assistantMessageId,
                    text: finalText,
                    startedAt: turnStartedAt,
                    startedBy,
                    running: false,
                  },
                  at: Date.now(),
                });
              }
              if (finalText && finalText !== initialText) {
                tailAssistantText = finalText;
                runRecord.chars = finalText.length;
                runRecord.finalChars = finalText.length;
                await updateHistoryMessageText(room.id, assistantMessageId, finalText).catch(
                  () => false,
                );
                const diskLen = await diskTextLength(room.id, assistantMessageId);
                runRecord.diskChars = diskLen ?? finalText.length;
                if (tail.reason === "idle") {
                  setRunState(runRecord, "concluida");
                  runRecord.integrity = diskLen === finalText.length ? "ok" : "unknown";
                  runRecord.completedAt = Date.now();
                }
                await saveRunProgress(room.id, {
                  id: assistantMessageId,
                  role: "assistant",
                  text: finalText,
                  createdAt: turnStartedAt,
                  startedBy,
                  run: runRecord,
                }).catch(() => undefined);
                broadcastRun();
              }
              info = rec.finalizeFinal(`tail-${tail.reason}`, tail.tailComplete);
              // Reaching the tail cap is not proof Cursor finished; only a
              // confirmed idle window clears the prompt lock.
              if (tail.reason === "idle") {
                setCursorWorking(room.id, null);
              } else {
                const inspected = await inspectCursorWindow(room.cdpTitle);
                if (inspected.state === "idle") {
                  setCursorWorking(room.id, null);
                } else {
                  setCursorWorking(
                    room.id,
                    inspected.state === "busy"
                      ? inspected.reason
                      : (getCursorWorkingReason(room.id) ?? "cdp-unknown"),
                  );
                }
              }
            } catch (err) {
              console.error(`[console] tail failed messageId=${assistantMessageId}`, err);
              try {
                info = rec.finalizeFinal("tail-error", false);
              } catch {
                // ignore
              }
              const inspected = await inspectCursorWindow(room.cdpTitle);
              if (inspected.state === "idle") {
                setCursorWorking(room.id, null);
              } else {
                setCursorWorking(
                  room.id,
                  inspected.state === "busy"
                    ? inspected.reason
                    : (getCursorWorkingReason(room.id) ?? "cdp-unknown"),
                );
              }
            }
            await updateHistoryConsoleLog(room.id, assistantMessageId, info).catch(() => false);
            broadcast(room.id, {
              type: "console_updated",
              data: { messageId: assistantMessageId, consoleLog: info, tailComplete },
              at: Date.now(),
            });
            console.log(
              `[console] tail done room=${room.id} messageId=${assistantMessageId} complete=${tailComplete} bytes=${info.bytes} cursorWorking=${isCursorWorking(room.id)}`,
            );
          })();
        } else {
          try {
            rec.finalizeFinal(
              endReasonForLog,
              endReasonForLog === "stable+grace" || endReasonForLog === "finished",
            );
          } catch {
            // bundle was already built by finalizeTurn; download still works
          }
        }
      }
      touchRoomActivity(room.id);
      setStreamingMessageId(room.id, null);
      // The bridge releasing its observation does not mean Cursor finished:
      // keep the prompt lock while a decision is pending or the console tail
      // is still following background work.
      if (getPendingDecision(room.id)) {
        setCursorWorking(room.id, "decision");
      } else if (needsConsoleTail) {
        setCursorWorking(room.id, endReasonForLog || "shell-background");
      } else {
        setCursorWorking(room.id, null);
      }
      if (!getPendingDecision(room.id)) {
        setRoomBusy(room.id, null);
      }
      console.log(
        `[chat] turn end room=${room.id} messageId=${assistantMessageId} by=${startedBy} pendingDecision=${Boolean(getPendingDecision(room.id))}`,
      );
    }
  })();

  return c.json({ ok: true, messageId: assistantMessageId });
});

app.post("/api/publish", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  if (!config.publishEnabled) return apiError(c, "publish_disabled", 403);
  const account = await findUserById(user.userId);
  if (!account || !config.publishUsers.includes(account.username)) {
    return apiError(c, "publish_forbidden", 403);
  }

  let message = "";
  let roomId = (c.req.query("room") || "").trim();
  try {
    const body = await c.req.json<{ message?: string; room?: string }>();
    message = typeof body.message === "string" ? body.message : "";
    if (typeof body.room === "string" && body.room.trim()) roomId = body.room.trim();
  } catch {
    return apiError(c, "invalid_json", 400);
  }

  const room = await readyRoom(c, roomId);
  if (isResponse(room)) return room;
  if (isRoomBusy(room.id)) {
    const by = getBusyBy(room.id);
    return by
      ? apiError(c, "agent_busy_by", 409, { name: by.displayName })
      : apiError(c, "agent_busy", 409);
  }

  setRoomBusy(room.id, { clientId: user.clientId, displayName: user.displayName });
  try {
    const output = await publishFolder(room.folder, message);
    const note = {
      id: newMessageId(),
      role: "system" as const,
      text: `${user.displayName} publicou.\n${output}`,
      displayName: user.displayName,
      createdAt: Date.now(),
    };
    await appendHistory(room.id, note);
    broadcast(room.id, { type: "system_message", data: note, at: note.createdAt });
    console.log(`[publish] room=${room.id} by=${account.username}`);
    return c.json({ ok: true });
  } catch (err) {
    const key = err instanceof Error ? err.message : "unknown_error";
    console.error(`[publish] room=${room.id} failed`, key);
    return apiError(c, key, 400);
  } finally {
    setRoomBusy(room.id, null);
  }
});

app.post("/api/decision", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  if (config.backend !== "cdp" && config.backend !== "daemon") {
    return apiError(c, "decision_sdk_unsupported", 409);
  }

  let optionId = "";
  let roomId = (c.req.query("room") || "").trim();
  let answersRaw: unknown;
  let skip = false;
  try {
    const body = await c.req.json<{
      optionId?: string;
      room?: string;
      answers?: unknown;
      skip?: boolean;
    }>();
    optionId = typeof body.optionId === "string" ? body.optionId.trim() : "";
    answersRaw = body.answers;
    skip = body.skip === true;
    if (typeof body.room === "string" && body.room.trim()) roomId = body.room.trim();
  } catch {
    return apiError(c, "invalid_json", 400);
  }
  const room = await readyRoom(c, roomId || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;

  if (config.backend === "daemon") {
    const decision = getPendingDecision(room.id);
    if (!decision?.interactionId) return apiError(c, "no_pending_decision", 409);

    let reply: { answers: DecisionAnswer[] } | { skip: true };
    let summary = "";
    if (skip) {
      reply = { skip: true };
      summary = "";
    } else {
      // Legacy single-button form: { optionId } answers a one-question card.
      const rawList: unknown[] = Array.isArray(answersRaw)
        ? answersRaw
        : optionId && decision.questions?.length === 1
          ? [{ questionId: decision.questions[0]!.id, optionIds: [optionId] }]
          : [];
      const answers: DecisionAnswer[] = rawList.map((a) => {
        const r = (a ?? {}) as { questionId?: unknown; optionIds?: unknown };
        return {
          questionId: typeof r.questionId === "string" ? r.questionId : "",
          optionIds: Array.isArray(r.optionIds) ? r.optionIds.filter((x): x is string => typeof x === "string") : [],
        };
      });
      const checked = validateAnswers(decision, answers);
      if (!checked.ok) return apiError(c, "unknown_decision_option", 400);
      reply = { answers: checked.answers };
      summary = summarizeChoice(decision, checked.answers);
    }

    const claim = claimDecision(room.id);
    if (!claim.ok) {
      return apiError(c, claim.reason === "claimed" ? "decision_already" : "no_pending_decision", 409);
    }
    try {
      await respondToDecision(room.id, decision, reply);
      clearPendingDecision(room.id, { by: user.displayName, optionId: skip ? "skip" : summary || "ok" });
      console.log(
        `[decision] room=${room.id} interaction=${decision.interactionId} ${skip ? "skipped" : `choice="${summary}"`} by=${user.displayName}`,
      );
      return c.json({ ok: true, skipped: skip, label: summary });
    } catch (err) {
      releaseDecisionClaim(room.id);
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[decision] room=${room.id} respond failed: ${msg}`);
      if (/already_resolved|not_found/.test(msg)) {
        clearPendingDecision(room.id);
        return apiError(c, "decision_resolved_elsewhere", 409);
      }
      return apiError(c, "decision_send_failed", 500);
    }
  }

  if (!optionId) return apiError(c, "unknown_decision_option", 400);

  const claim = claimDecision(room.id, optionId);
  if (!claim.ok) {
    if (claim.reason === "none") return apiError(c, "no_pending_decision", 409);
    if (claim.reason === "claimed") return apiError(c, "decision_already", 409);
    return apiError(c, "unknown_decision_option", 400);
  }

  try {
    const result = await clickDecision(optionId, room.cdpTitle);
    if (!result.ok) {
      if (result.error === "no-card") {
        clearPendingDecision(room.id);
        return apiError(c, "no_pending_decision", 409);
      }
      releaseDecisionClaim(room.id);
      return apiError(c, "decision_click_failed", 500);
    }
    clearPendingDecision(room.id, { by: user.displayName, optionId });
    console.log(`[decision] room=${room.id} option=${optionId} by=${user.displayName}`);
    return c.json({ ok: true, optionId, label: result.label || "" });
  } catch (err) {
    releaseDecisionClaim(room.id);
    return c.json(
      {
        error:
          err instanceof Error ? err.message : tApi(localeFromContext(c), "decision_click_failed"),
      },
      500,
    );
  }
});

app.post("/api/turn/release", requireAuth, async (c) => {
  const user = getSessionUser(c)!;
  const room = await readyRoom(c, (c.req.query("room") || "").trim() || GENERAL_ROOM_ID);
  if (isResponse(room)) return room;
  if (config.backend === "sdk" || config.backend === "daemon") {
    const cancelled = await cancelRoomTurn(room.id);
    if (cancelled) stopRequests.set(room.id, { name: user.displayName, at: Date.now() });
    console.log(`[turn-release] room=${room.id} by=${user.displayName} sdk-cancelled=${cancelled}`);
    return c.json({ ok: true, released: cancelled, cancelled });
  }
  const released = requestTurnRelease(room.cdpTitle);
  console.log(`[turn-release] room=${room.id} by=${user.displayName} released=${released}`);
  return c.json({ ok: true, released });
});

app.post("/api/upload", requireAuth, async (c) => {
  try {
    const body = await c.req.parseBody({ all: true });
    const room = await readyRoom(
      c,
      (typeof body.room === "string" ? body.room : "") || c.req.query("room") || GENERAL_ROOM_ID,
    );
    if (isResponse(room)) return room;
    const filesRaw = body.file ?? body.files;
    const files: File[] = [];
    if (filesRaw instanceof File) files.push(filesRaw);
    else if (Array.isArray(filesRaw)) {
      for (const item of filesRaw) {
        if (item instanceof File) files.push(item);
      }
    }
    if (files.length === 0) {
      return apiError(c, "no_file", 400);
    }

    const stored = [];
    for (const file of files) {
      stored.push(await storeUploadedFile(file, join(room.folder, ".cursor-web-bridge-uploads")));
    }
    return c.json({
      files: stored.map((s) => ({
        ...s.meta,
        hasImagePayload: Boolean(s.image),
      })),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : tApi(localeFromContext(c), "upload_failed") }, 400);
  }
});

app.get("/api/admin/capacity", requireAdmin, async (c) => {
  return c.json({
    own: await checkCapacity(false),
    shared: await checkCapacity(true),
  });
});

app.get("/api/admin/users", requireAdmin, async (c) => {
  return c.json({ users: await listUsers() });
});

app.post("/api/admin/users", requireAdmin, async (c) => {
  let body: { username?: string; displayName?: string; password?: string; role?: string };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, "invalid_json", 400);
  }
  try {
    const created = await createUser({
      username: body.username || "",
      displayName: body.displayName || "",
      password: body.password || "",
      role: body.role === "admin" ? "admin" : "member",
    });
    return c.json({ ok: true, user: created });
  } catch (err) {
    return apiError(c, err instanceof Error ? err.message : "user_invalid", 400);
  }
});

app.delete("/api/admin/users/:id", requireAdmin, async (c) => {
  const actor = getSessionUser(c)!;
  try {
    await deleteUser(c.req.param("id"), actor.userId);
    return c.json({ ok: true });
  } catch (err) {
    return apiError(c, err instanceof Error ? err.message : "user_missing", 400);
  }
});

app.post("/api/admin/rooms", requireAdmin, async (c) => {
  const actor = getSessionUser(c)!;
  let body: { title?: string; sharedDeps?: boolean; force?: boolean };
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, "invalid_json", 400);
  }
  try {
    const created = await createWorkspace({
      title: body.title || "",
      createdBy: actor.userId,
      sharedDeps: Boolean(body.sharedDeps),
      force: Boolean(body.force),
    });
    return c.json({ ok: true, room: created.room, capacity: created.capacity }, 202);
  } catch (err) {
    const packed = capacityBody(err);
    if (packed) {
      return c.json(
        { error: tApi(localeFromContext(c), packed.error), capacity: packed.capacity },
        409,
      );
    }
    return apiError(c, err instanceof Error ? err.message : "workspace_failed", 400);
  }
});

app.delete("/api/admin/rooms/:id", requireAdmin, async (c) => {
  let body: { keepFolder?: boolean; force?: boolean } = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }
  try {
    await deleteWorkspace({
      id: c.req.param("id"),
      keepFolder: Boolean(body.keepFolder),
      force: Boolean(body.force),
    });
    return c.json({ ok: true });
  } catch (err) {
    if (err instanceof Error && err.message === "workspace_dirty") {
      return c.json(
        {
          error: tApi(localeFromContext(c), "workspace_dirty"),
          detail: (err as Error & { detail?: string }).detail || "",
        },
        409,
      );
    }
    return apiError(c, err instanceof Error ? err.message : "workspace_failed", 400);
  }
});

const publicRelative = relative(process.cwd(), config.publicDir) || "public";
app.use(
  "/*",
  serveStatic({
    root: publicRelative,
  }),
);

async function main(): Promise<void> {
  await initStore();
  const recoveredConsoles = await recoverInterruptedConsoles().catch((err) => {
    console.error("[console] recovery failed", err);
    return 0;
  });
  if (recoveredConsoles > 0) {
    console.log(`[console] recovered ${recoveredConsoles} interrupted capture(s)`);
  }
  // Runs interrupted by a restart: partial reply goes to history as
  // aguardando_reconciliacao instead of vanishing with the process.
  try {
    let reconciled = 0;
    for (const room of await listRooms()) {
      reconciled += await reconcileInterruptedRunsForRoom(room.id);
    }
    if (reconciled > 0) console.log(`[run] reconciled ${reconciled} interrupted run(s)`);
  } catch (err) {
    console.error("[run] reconciliation failed", err);
  }
  await prepareWorkspaceBase();
  if (config.backend === "cdp") {
    void ensureAllWindows();
    startIdleWindowCloser();
  }

  console.log(`[bridge] backend -> ${config.backend}`);
  if (config.backend === "cdp") {
    console.log(`[bridge] cdp -> ${config.cursorCdpUrl}`);
  } else if (config.backend === "daemon") {
    // Fail loud before serving: the daemon must answer and run the local loop.
    const daemon = await checkDaemon();
    if (!daemon.ok) {
      throw new Error(
        `[bridge] daemon not ready on ${config.daemonSocket}: ${daemon.error ?? "local loop disabled"}`,
      );
    }
    console.log(`[bridge] daemon -> ${config.daemonSocket} model=${journalModelLabel()}`);
    // Pending agent questions (also from turns the daemon started itself) show up as cards.
    await watchKnownRooms();
  } else {
    // Fail loud before serving: an SDK instance with an unavailable model
    // must not start (and never silently fall back to another model).
    await validateSdkModel();
    console.log(`[bridge] cwd agent -> ${config.cursorCwd}`);
    console.log(`[bridge] sdk model -> ${journalModelLabel()}`);
  }
  console.log(`[bridge] starting on http://${config.bindHost}:${config.port}`);

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.bindHost,
    },
    () => {
      console.log(`[bridge] listening on http://${config.bindHost}:${config.port}`);
    },
  );

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `[bridge] port ${config.port} already in use. Change PORT in .env or stop the other process.`,
      );
    } else {
      console.error("[bridge] server error:", err);
    }
    process.exit(1);
  });
}

void main();

