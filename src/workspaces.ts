import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { config } from "./config.js";
import { closeCursorWindow, cursorWindowOpen, inspectCursorWindow, openCursorFolder } from "./cdp/bridge.js";
import { slugForFolder } from "./console-recorder.js";
import {
  getPendingDecision,
  isRoomBusy,
  roomHasActiveViewers,
  roomLastActivityAt,
  touchRoomActivity,
} from "./room.js";
import {
  GENERAL_ROOM_ID,
  getRoom,
  listRooms,
  removeRoomRecord,
  saveRoom,
  type RoomRecord,
} from "./store.js";

export type CapacityLevel = "ok" | "warn" | "block";

export type Capacity = {
  level: CapacityLevel;
  memAvailableMb: number;
  swapFreeMb: number;
  diskFreeMb: number;
  diskCostMb: number;
  ramCostMb: number;
  roomCount: number;
  maxRooms: number;
  reason: string;
};

async function meminfo(): Promise<{ memAvailableMb: number; swapFreeMb: number }> {
  const text = await readFile("/proc/meminfo", "utf8");
  const mb = (key: string) => {
    const match = text.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"));
    return match ? Math.floor(Number(match[1]) / 1024) : 0;
  };
  return { memAvailableMb: mb("MemAvailable"), swapFreeMb: mb("SwapFree") };
}

export async function diskFreeMb(path: string): Promise<number> {
  const { statfs } = await import("node:fs/promises");
  const stats = await statfs(path);
  return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
}

export async function checkCapacity(sharedDeps: boolean): Promise<Capacity> {
  const mem = await meminfo();
  const disk = await diskFreeMb(config.workspacesBase);
  const rooms = await listRooms();
  const roomCount = rooms.filter((room) => room.removable).length;
  const ramCostMb = config.workspaceEstRamMb;
  const diskCostMb = sharedDeps ? config.workspaceEstDiskSharedMb : config.workspaceEstDiskMb;
  const maxRooms = config.maxWorkspaces;

  let level: CapacityLevel = "ok";
  const reasons: string[] = [];

  if (maxRooms > 0 && roomCount >= maxRooms) {
    level = "block";
    reasons.push(`limite de ${maxRooms} abas`);
  }
  const memLeft = mem.memAvailableMb - ramCostMb;
  if (memLeft < 300) {
    level = "block";
    reasons.push(`memória livre ${mem.memAvailableMb} MB, a aba pede cerca de ${ramCostMb} MB`);
  } else if (memLeft < 1024 && level !== "block") {
    level = "warn";
    reasons.push(`memória fica apertada (${memLeft} MB depois da aba)`);
  }
  if (disk < diskCostMb + 1024) {
    level = "block";
    reasons.push(`disco livre ${disk} MB, a aba pede cerca de ${diskCostMb} MB`);
  } else if (disk - diskCostMb < 3072 && level !== "block") {
    level = "warn";
    reasons.push(`disco livre depois da aba fica abaixo de 3 GB`);
  }

  return {
    level,
    memAvailableMb: mem.memAvailableMb,
    swapFreeMb: mem.swapFreeMb,
    diskFreeMb: disk,
    diskCostMb,
    ramCostMb,
    roomCount,
    maxRooms,
    reason: reasons.join(" ") || "recursos suficientes",
  };
}

export function slugFromTitle(title: string): string {
  const slug = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)) {
    throw new Error("workspace_title_invalid");
  }
  return slug;
}

function run(cmd: string, args: string[], cwd?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd, env: process.env });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      if (out.length > 20_000) out = out.slice(-20_000);
    });
    child.stderr.on("data", (chunk) => {
      out += String(chunk);
      if (out.length > 20_000) out = out.slice(-20_000);
    });
    child.on("error", (err) => resolvePromise({ code: 1, out: err.message }));
    child.on("close", (code) => resolvePromise({ code: code ?? 1, out }));
  });
}

async function uniqueSlug(base: string): Promise<{ slug: string; folder: string }> {
  const rooms = await listRooms();
  const used = new Set(rooms.map((room) => room.id));
  for (let n = 0; n < 50; n += 1) {
    const slug = n === 0 ? base : `${base}-${n + 1}`;
    if (slug === GENERAL_ROOM_ID) continue;
    const folder = resolve(config.workspacesBase, slug);
    if (!folder.startsWith(resolve(config.workspacesBase) + "/")) {
      throw new Error("workspace_path");
    }
    if (used.has(slug) || folder === resolve(config.cursorCwd)) continue;
    try {
      await lstat(folder);
      continue;
    } catch {
      return { slug, folder };
    }
  }
  throw new Error("workspace_path");
}

async function finishWorkspace(room: RoomRecord, branch: string): Promise<void> {
  try {
    const added = await run("git", [
      "-C",
      config.cursorCwd,
      "worktree",
      "add",
      "-b",
      branch,
      room.folder,
      "HEAD",
    ]);
    if (added.code !== 0) throw new Error(added.out.trim() || "git worktree add failed");

    if (room.sharedDeps) {
      await symlink(join(config.cursorCwd, "node_modules"), join(room.folder, "node_modules"));
    } else {
      const installed = await run("npm", ["install", "--no-audit", "--no-fund"], room.folder);
      if (installed.code !== 0) {
        throw new Error(installed.out.trim().slice(-1500) || "npm install failed");
      }
    }

    // SDK mode has no IDE window: the worktree is ready as soon as deps are in.
    if (config.backend === "cdp") {
      await openCursorFolder(room.folder);
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        if (await cursorWindowOpen(room.cdpTitle)) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (!(await cursorWindowOpen(room.cdpTitle))) {
        throw new Error("a janela do Cursor não apareceu no CDP");
      }
    }

    room.status = "ready";
    room.statusError = undefined;
    await saveRoom(room);
    console.log(`[workspace] ready id=${room.id} folder=${room.folder}`);
  } catch (err) {
    room.status = "error";
    room.statusError = err instanceof Error ? err.message : String(err);
    await saveRoom(room);
    console.error(`[workspace] failed id=${room.id}`, room.statusError);
  }
}

export async function createWorkspace(opts: {
  title: string;
  createdBy: string;
  sharedDeps: boolean;
  force: boolean;
}): Promise<{ room: RoomRecord; capacity: Capacity }> {
  const title = opts.title.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!title) throw new Error("workspace_title_invalid");
  const capacity = await checkCapacity(opts.sharedDeps);
  if (capacity.level === "block") {
    const error = new Error("workspace_blocked");
    (error as Error & { capacity: Capacity }).capacity = capacity;
    throw error;
  }
  if (capacity.level === "warn" && !opts.force) {
    const error = new Error("workspace_warn");
    (error as Error & { capacity: Capacity }).capacity = capacity;
    throw error;
  }

  const base = slugFromTitle(title);
  const { slug, folder } = await uniqueSlug(base);
  const room: RoomRecord = {
    id: slug,
    title,
    folder,
    cdpTitle: basename(folder),
    createdBy: opts.createdBy,
    createdAt: Date.now(),
    sharedDeps: opts.sharedDeps,
    removable: true,
    status: "creating",
  };
  await saveRoom(room);
  void finishWorkspace(room, `ws/${slug}`);
  return { room, capacity };
}

export async function deleteWorkspace(opts: {
  id: string;
  keepFolder: boolean;
  force: boolean;
}): Promise<void> {
  const room = await getRoom(opts.id);
  if (!room) throw new Error("room_unknown");
  if (!room.removable || room.id === GENERAL_ROOM_ID) throw new Error("room_fixed");

  if (!opts.keepFolder) {
    try {
      await lstat(room.folder);
      const dirty = await run("git", ["-C", room.folder, "status", "--porcelain"]);
      if (dirty.out.trim() && !opts.force) {
        const error = new Error("workspace_dirty");
        (error as Error & { detail: string }).detail = dirty.out.trim().slice(0, 1500);
        throw error;
      }
    } catch (err) {
      if (err instanceof Error && err.message === "workspace_dirty") throw err;
    }
  }

  try {
    await closeCursorWindow(room.cdpTitle);
  } catch (err) {
    console.warn(`[workspace] close window ${room.id}`, err instanceof Error ? err.message : err);
  }

  if (!opts.keepFolder) {
    const removed = await run("git", [
      "-C",
      config.cursorCwd,
      "worktree",
      "remove",
      "--force",
      room.folder,
    ]);
    if (removed.code !== 0) {
      await rm(room.folder, { recursive: true, force: true });
      await run("git", ["-C", config.cursorCwd, "worktree", "prune"]);
    }
    await run("git", ["-C", config.cursorCwd, "branch", "-D", `ws/${room.id}`]);
  }

  await rm(join(config.dataDir, "rooms", room.id), { recursive: true, force: true });
  await removeRoomRecord(room.id);
  console.log(`[workspace] removed id=${room.id} keepFolder=${opts.keepFolder}`);
}

export async function ensureRoomWindow(room: RoomRecord): Promise<void> {
  // SDK mode has no IDE window: never spawn Cursor there (RAM waste).
  if (config.backend !== "cdp") return;
  if (room.status !== "ready") return;
  if (await cursorWindowOpen(room.cdpTitle)) return;
  console.log(`[workspace] reopening window id=${room.id}`);
  await openCursorFolder(room.folder);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await cursorWindowOpen(room.cdpTitle)) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  console.warn(`[workspace] window id=${room.id} did not appear`);
}

async function recentMtimeIn(dir: string, cutoff: number, depth: number): Promise<boolean> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && (await recentMtimeIn(full, cutoff, depth - 1))) return true;
      continue;
    }
    try {
      const info = await stat(full);
      if (info.mtimeMs > cutoff) return true;
    } catch {
      // ignore vanished files
    }
  }
  return false;
}

/**
 * Cheap disk signal that the Cursor window is doing work on its own (agent
 * started directly in the IDE, or a released turn still running): any
 * terminal transcript or agent transcript for this folder changed recently.
 */
export async function recentCursorFileActivity(folder: string, limitMs: number): Promise<boolean> {
  const base = join(config.cursorProjectsDir, slugForFolder(folder));
  const cutoff = Date.now() - Math.max(0, limitMs);
  if (await recentMtimeIn(join(base, "terminals"), cutoff, 0)) return true;
  return recentMtimeIn(join(base, "agent-transcripts"), cutoff, 2);
}

async function closeIdleWindows(): Promise<void> {
  const limitMs = config.roomIdleCloseMin * 60_000;
  if (!Number.isFinite(limitMs) || limitMs <= 0) return;
  const now = Date.now();
  const rooms = await listRooms();
  for (const room of rooms) {
    if (room.id === GENERAL_ROOM_ID || !room.removable || room.status !== "ready") continue;
    if (isRoomBusy(room.id) || getPendingDecision(room.id)) continue;
    // Someone is watching the room: never close the window under them.
    if (roomHasActiveViewers(room.id)) continue;
    if (now - roomLastActivityAt(room.id) < limitMs) continue;
    if (!(await cursorWindowOpen(room.cdpTitle))) continue;
    // Work that bypassed the bridge (direct IDE use, released turn still
    // running) does not move roomLastActivityAt; check the window itself.
    if (await recentCursorFileActivity(room.folder, limitMs)) {
      touchRoomActivity(room.id);
      console.log(`[workspace] skip idle close id=${room.id} reason=files`);
      continue;
    }
    const inspected = await inspectCursorWindow(room.cdpTitle);
    if (inspected.state !== "idle") {
      touchRoomActivity(room.id);
      const reason = inspected.state === "busy" ? inspected.reason : "cdp-unknown";
      console.log(`[workspace] skip idle close id=${room.id} reason=${reason}`);
      continue;
    }
    console.log(`[workspace] closing idle window id=${room.id} reason=idle-verified`);
    try {
      await closeCursorWindow(room.cdpTitle);
    } catch (err) {
      console.warn(`[workspace] idle close ${room.id}`, err instanceof Error ? err.message : err);
    }
  }
}

export function startIdleWindowCloser(): void {
  if (!Number.isFinite(config.roomIdleCloseMin) || config.roomIdleCloseMin <= 0) return;
  console.log(`[workspace] idle close every 5 min after ${config.roomIdleCloseMin} min`);
  const timer = setInterval(() => {
    void closeIdleWindows().catch((err) => {
      console.warn("[workspace] idle close", err instanceof Error ? err.message : err);
    });
  }, 5 * 60 * 1000);
  timer.unref();
}

export async function ensureAllWindows(): Promise<void> {
  const rooms = await listRooms();
  for (const room of rooms) {
    try {
      await ensureRoomWindow(room);
    } catch (err) {
      console.warn(`[workspace] ensure ${room.id}`, err instanceof Error ? err.message : err);
    }
  }
}

export async function prepareWorkspaceBase(): Promise<void> {
  await mkdir(config.workspacesBase, { recursive: true });
}
