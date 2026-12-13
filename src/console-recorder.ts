import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
  appendFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { config } from "./config.js";
import { updateHistoryConsoleLog, type ConsoleLogMeta } from "./history.js";
import type { ConsoleChunk, ConsoleRecorderLike } from "./types.js";

/**
 * Per-turn full console capture.
 *
 * One recorder per assistant message appends to
 * data/rooms/<roomId>/console/<messageId>.log (fsynced ~1s) so the output
 * survives a bridge crash, and builds a downloadable zip bundle
 * (console.log + manifest.json + terminals/ + transcript.jsonl).
 * The manifest declares coverage and gaps instead of failing silently.
 */

export type ConsoleGap = { start: number; end: number; kind: string };

export type ConsoleManifest = {
  roomId: string;
  messageId: string;
  folder: string;
  startedAt: number;
  reason: string;
  complete: boolean;
  capturing: boolean;
  finalClosed: boolean;
  logFile: string;
  bytes: number;
  sources: Record<string, number>;
  gaps: ConsoleGap[];
  truncated: boolean;
  terminals: Array<{ path: string; bytes: number }>;
  transcript: string | null;
  bundleError?: string;
  updatedAt: number;
};

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function isSafeConsoleId(id: string): boolean {
  return SAFE_ID.test(id);
}

/** Cursor project slug: "/home/x/proj" -> "home-x-proj" (no leading dash). */
export function slugForFolder(folder: string): string {
  return folder.replace(/\//g, "-").replace(/^-+/, "");
}

export function consoleDirFor(roomId: string): string {
  return join(config.dataDir, "rooms", roomId, "console");
}

function logPathFor(roomId: string, messageId: string): string {
  return join(consoleDirFor(roomId), `${messageId}.log`);
}

function manifestPathFor(roomId: string, messageId: string): string {
  return join(consoleDirFor(roomId), `${messageId}.manifest.json`);
}

function zipPathFor(roomId: string, messageId: string): string {
  return join(consoleDirFor(roomId), `${messageId}.zip`);
}

function stagingDirFor(roomId: string, messageId: string): string {
  return join(consoleDirFor(roomId), `${messageId}.bundle`);
}

function transcriptCopyFor(roomId: string, messageId: string): string {
  return join(consoleDirFor(roomId), `${messageId}.transcript.jsonl`);
}

export class ConsoleRecorder implements ConsoleRecorderLike {
  readonly roomId: string;
  readonly messageId: string;
  readonly folder: string;
  readonly startedAt: number;

  private fd: number;
  private bytes = 0;
  private sources: Record<string, number> = {};
  private gaps: ConsoleGap[] = [];
  private truncated = false;
  private reason = "running";
  private complete = false;
  private capturing = true;
  private finalClosed = false;
  private lastFsyncAt = 0;
  private terminalOffsets = new Map<string, number>();
  private touchedTerminals = new Map<string, number>();
  private transcriptSource: string | null = null;

  constructor(opts: { roomId: string; messageId: string; folder: string; startedAt: number }) {
    this.roomId = opts.roomId;
    this.messageId = opts.messageId;
    this.folder = opts.folder;
    this.startedAt = opts.startedAt;
    mkdirSync(consoleDirFor(this.roomId), { recursive: true });
    const logPath = logPathFor(this.roomId, this.messageId);
    this.bytes = existsSync(logPath) ? statSync(logPath).size : 0;
    this.fd = openSync(logPath, "a");
    this.snapshotTerminalOffsets();
    this.append(
      "session",
      `room=${this.roomId} message=${this.messageId} folder=${this.folder} startedAt=${new Date(this.startedAt).toISOString()}`,
    );
    this.writeManifest();
  }

  private writePayload(kind: string, payload: string): void {
    if (this.finalClosed) return;
    const byteLen = Buffer.byteLength(payload, "utf8");
    const maxBytes = Math.max(1024 * 1024, config.consoleMaxMb * 1024 * 1024);
    if (this.bytes + byteLen > maxBytes) {
      if (!this.truncated) {
        this.truncated = true;
        try {
          writeSync(this.fd, `\n[${new Date().toISOString()}] [console] [TRUNCADO: limite de ${config.consoleMaxMb} MB atingido]\n`);
        } catch {
          // ignore: disk trouble already surfaced elsewhere
        }
      }
      return;
    }
    writeSync(this.fd, payload);
    this.bytes += byteLen;
    this.sources[kind] = (this.sources[kind] || 0) + byteLen;
    const now = Date.now();
    if (now - this.lastFsyncAt >= 1000) {
      try {
        fsyncSync(this.fd);
      } catch {
        // ignore
      }
      this.lastFsyncAt = now;
    }
  }

  append(kind: string, text: string): void {
    if (this.finalClosed || !text) return;
    if (kind === "assistant") {
      // Token stream: keep it raw/readable, no per-chunk header.
      this.writePayload(kind, text);
      return;
    }
    const body = text.endsWith("\n") ? text : `${text}\n`;
    this.writePayload(kind, `\n[${new Date().toISOString()}] [${kind}]\n${body}`);
  }

  noteGap(start: number, end: number, kind: string): void {
    if (end <= start) return;
    this.gaps.push({ start, end, kind });
    this.append(
      "gap",
      `${kind} ${new Date(start).toISOString()} .. ${new Date(end).toISOString()} (${end - start}ms sem leitura do Cursor)`,
    );
  }

  private terminalsDir(): string {
    return join(config.cursorProjectsDir, slugForFolder(this.folder), "terminals");
  }

  private snapshotTerminalOffsets(): void {
    try {
      for (const name of readdirSync(this.terminalsDir())) {
        if (!name.endsWith(".txt")) continue;
        const full = join(this.terminalsDir(), name);
        try {
          this.terminalOffsets.set(full, statSync(full).size);
        } catch {
          // raced a delete; ignore
        }
      }
    } catch {
      // no project dir yet
    }
  }

  pollTerminals(): ConsoleChunk[] {
    const chunks: ConsoleChunk[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(this.terminalsDir()).filter((n) => n.endsWith(".txt")).sort();
    } catch {
      return chunks;
    }
    for (const name of names) {
      const full = join(this.terminalsDir(), name);
      let size = 0;
      try {
        size = statSync(full).size;
      } catch {
        continue;
      }
      let offset = this.terminalOffsets.get(full);
      if (offset === undefined) offset = 0; // file created during the turn
      if (size < offset) offset = 0; // rotated/truncated
      if (size <= offset) {
        this.terminalOffsets.set(full, offset);
        continue;
      }
      const toRead = Math.min(size - offset, 2 * 1024 * 1024);
      const buf = Buffer.alloc(toRead);
      let read = 0;
      try {
        const fh = openSync(full, "r");
        try {
          read = readSync(fh, buf, 0, toRead, offset);
        } finally {
          closeSync(fh);
        }
      } catch {
        continue;
      }
      if (read <= 0) continue;
      this.terminalOffsets.set(full, offset + read);
      this.touchedTerminals.set(full, (this.touchedTerminals.get(full) || 0) + read);
      const text = buf.subarray(0, read).toString("utf8");
      if (text) chunks.push({ kind: `terminal:${name}`, text });
    }
    return chunks;
  }

  captureTranscript(): string | null {
    const base = join(config.cursorProjectsDir, slugForFolder(this.folder), "agent-transcripts");
    let best: { path: string; mtime: number } | null = null;
    try {
      for (const chatDir of readdirSync(base, { withFileTypes: true })) {
        if (!chatDir.isDirectory()) continue;
        const dir = join(base, chatDir.name);
        for (const file of readdirSync(dir)) {
          if (!file.endsWith(".jsonl")) continue;
          const full = join(dir, file);
          try {
            const mtime = statSync(full).mtimeMs;
            if (mtime >= this.startedAt - 2000 && (!best || mtime > best.mtime)) {
              best = { path: full, mtime };
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      return this.transcriptSource;
    }
    if (!best) return this.transcriptSource;
    try {
      copyFileSync(best.path, transcriptCopyFor(this.roomId, this.messageId));
      this.transcriptSource = best.path;
    } catch {
      // transcript copy is best-effort; manifest declares the source path
      this.transcriptSource = best.path;
    }
    return this.transcriptSource;
  }

  private manifest(): ConsoleManifest {
    return {
      roomId: this.roomId,
      messageId: this.messageId,
      folder: this.folder,
      startedAt: this.startedAt,
      reason: this.reason,
      complete: this.complete,
      capturing: this.capturing,
      finalClosed: this.finalClosed,
      logFile: `${this.messageId}.log`,
      bytes: this.bytes,
      sources: { ...this.sources },
      gaps: [...this.gaps],
      truncated: this.truncated,
      terminals: [...this.touchedTerminals.entries()].map(([path, bytes]) => ({ path, bytes })),
      transcript: this.transcriptSource,
      updatedAt: Date.now(),
    };
  }

  private writeManifest(): void {
    try {
      writeFileSync(manifestPathFor(this.roomId, this.messageId), `${JSON.stringify(this.manifest(), null, 2)}\n`, "utf8");
    } catch {
      // manifest is advisory; the .log itself is the source of truth
    }
  }

  meta(): ConsoleLogMeta {
    return {
      file: `${this.messageId}.log`,
      bytes: this.bytes,
      complete: this.complete,
      reason: this.reason,
      capturing: this.capturing,
    };
  }

  /** End-of-turn seal: footer + bundle. capturing=true keeps the tail open. */
  finalizeTurn(reason: string, capturing: boolean): ConsoleLogMeta {
    if (this.finalClosed) return this.meta();
    this.reason = reason;
    this.capturing = capturing;
    this.complete = !capturing;
    this.append("turn-end", `reason=${reason} capturing=${capturing}`);
    try {
      fsyncSync(this.fd);
    } catch {
      // ignore
    }
    this.buildBundle();
    this.writeManifest();
    return this.meta();
  }

  /** Final seal after the tail (or right away when no tail is needed). */
  finalizeFinal(reason: string, complete: boolean): ConsoleLogMeta {
    if (this.finalClosed) return this.meta();
    this.captureTranscript();
    this.reason = reason;
    this.complete = complete;
    this.capturing = false;
    this.append("console-final", `reason=${reason} complete=${complete}`);
    try {
      fsyncSync(this.fd);
    } catch {
      // ignore
    }
    this.buildBundle();
    this.finalClosed = true;
    try {
      closeSync(this.fd);
    } catch {
      // ignore
    }
    this.writeManifest();
    return this.meta();
  }

  buildBundle(): string | null {
    try {
      fsyncSync(this.fd);
    } catch {
      // ignore
    }
    const manifest = this.manifest();
    const result = buildBundleOnDisk(this.roomId, this.messageId, manifest);
    if (result.error) manifest.bundleError = result.error;
    try {
      writeFileSync(manifestPathFor(this.roomId, this.messageId), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    } catch {
      // ignore
    }
    return result.zipPath;
  }
}

export async function startRecorder(opts: {
  roomId: string;
  messageId: string;
  folder: string;
  startedAt: number;
}): Promise<ConsoleRecorder> {
  if (!isSafeConsoleId(opts.roomId) || !isSafeConsoleId(opts.messageId)) {
    throw new Error(`console recorder: unsafe id room=${opts.roomId} message=${opts.messageId}`);
  }
  return new ConsoleRecorder(opts);
}

/** Recreate staging/zip from on-disk state (log + manifest). Returns zip path or error. */
export function buildBundleOnDisk(
  roomId: string,
  messageId: string,
  manifest: ConsoleManifest,
): { zipPath: string | null; error?: string } {
  const logPath = logPathFor(roomId, messageId);
  if (!existsSync(logPath)) return { zipPath: null, error: "log_missing" };
  const staging = stagingDirFor(roomId, messageId);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  copyFileSync(logPath, join(staging, "console.log"));
  writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const transcriptCopy = transcriptCopyFor(roomId, messageId);
  if (existsSync(transcriptCopy)) {
    try {
      copyFileSync(transcriptCopy, join(staging, "transcript.jsonl"));
    } catch {
      // ignore
    }
  } else if (manifest.transcript && existsSync(manifest.transcript)) {
    try {
      copyFileSync(manifest.transcript, join(staging, "transcript.jsonl"));
    } catch {
      // ignore
    }
  }

  const touched = manifest.terminals || [];
  if (touched.length > 0) {
    const termDir = join(staging, "terminals");
    mkdirSync(termDir, { recursive: true });
    const used = new Set<string>();
    for (const term of touched) {
      if (!existsSync(term.path)) continue;
      let name = basename(term.path);
      let n = 1;
      while (used.has(name)) {
        name = `${n}-${basename(term.path)}`;
        n += 1;
      }
      used.add(name);
      try {
        copyFileSync(term.path, join(termDir, name));
      } catch {
        // ignore
      }
    }
  }

  const zipPath = zipPathFor(roomId, messageId);
  rmSync(zipPath, { force: true });
  const res = spawnSync("zip", ["-r", "-q", zipPath, "."], { cwd: staging, encoding: "utf8" });
  if (res.status !== 0 || !existsSync(zipPath)) {
    return { zipPath: null, error: (res.stderr || res.stdout || "zip_failed").toString().slice(0, 500) };
  }
  return { zipPath };
}

function readManifest(roomId: string, messageId: string): ConsoleManifest | null {
  try {
    const parsed = JSON.parse(
      readFileSync(manifestPathFor(roomId, messageId), "utf8"),
    ) as ConsoleManifest;
    if (parsed && typeof parsed.messageId === "string") return parsed;
  } catch {
    // missing/corrupt manifest
  }
  return null;
}

export function consoleLogExists(roomId: string, messageId: string): boolean {
  return (
    isSafeConsoleId(roomId) &&
    isSafeConsoleId(messageId) &&
    existsSync(logPathFor(roomId, messageId))
  );
}

export type ConsoleDownload = {
  path: string;
  downloadName: string;
  contentType: string;
};

export function resolveConsoleDownload(
  roomId: string,
  messageId: string,
  format: "log" | "zip",
): ConsoleDownload | null {
  if (!isSafeConsoleId(roomId) || !isSafeConsoleId(messageId)) return null;
  const logPath = logPathFor(roomId, messageId);
  if (!existsSync(logPath)) return null;
  if (format === "log") {
    return {
      path: logPath,
      downloadName: `console-${messageId}.log`,
      contentType: "text/plain; charset=utf-8",
    };
  }
  let zipPath = zipPathFor(roomId, messageId);
  if (!existsSync(zipPath)) {
    const manifest =
      readManifest(roomId, messageId) ||
      ({
        roomId,
        messageId,
        folder: "",
        startedAt: 0,
        reason: "rebuilt",
        complete: false,
        capturing: false,
        finalClosed: false,
        logFile: `${messageId}.log`,
        bytes: statSync(logPath).size,
        sources: {},
        gaps: [{ start: 0, end: 0, kind: "bundle-rebuilt-at-download" }],
        truncated: false,
        terminals: [],
        transcript: null,
        updatedAt: Date.now(),
      } satisfies ConsoleManifest);
    const built = buildBundleOnDisk(roomId, messageId, manifest);
    zipPath = built.zipPath || zipPath;
  }
  if (!existsSync(zipPath)) {
    // Zip unavailable (e.g. no zip binary): still guarantee a download.
    return {
      path: logPath,
      downloadName: `console-${messageId}.log`,
      contentType: "text/plain; charset=utf-8",
    };
  }
  return {
    path: zipPath,
    downloadName: `console-${messageId}.zip`,
    contentType: "application/zip",
  };
}

export function removeConsole(roomId: string, messageId: string): void {
  if (!isSafeConsoleId(roomId) || !isSafeConsoleId(messageId)) return;
  const dir = consoleDirFor(roomId);
  rmSync(logPathFor(roomId, messageId), { force: true });
  rmSync(zipPathFor(roomId, messageId), { force: true });
  rmSync(manifestPathFor(roomId, messageId), { force: true });
  rmSync(transcriptCopyFor(roomId, messageId), { force: true });
  rmSync(join(dir, `${messageId}.bundle`), { recursive: true, force: true });
}

export function clearConsoles(roomId: string): void {
  if (!isSafeConsoleId(roomId)) return;
  rmSync(consoleDirFor(roomId), { recursive: true, force: true });
}

/**
 * Boot recovery: logs whose turn never sealed (bridge crashed mid-turn) are
 * closed as interrupted, bundled, and pointed to from room history again.
 */
export async function recoverInterruptedConsoles(): Promise<number> {
  const roomsRoot = join(config.dataDir, "rooms");
  let recovered = 0;
  let roomDirs: string[] = [];
  try {
    roomDirs = readdirSync(roomsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return 0;
  }
  for (const roomId of roomDirs) {
    const dir = consoleDirFor(roomId);
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".manifest.json"));
    } catch {
      continue;
    }
    for (const file of files) {
      const messageId = file.replace(/\.manifest\.json$/, "");
      if (!isSafeConsoleId(roomId) || !isSafeConsoleId(messageId)) continue;
      const manifest = readManifest(roomId, messageId);
      if (!manifest || manifest.finalClosed) continue;
      const logPath = logPathFor(roomId, messageId);
      if (!existsSync(logPath)) continue;
      try {
        appendFileSync(
          logPath,
          `\n[${new Date().toISOString()}] [console-final] reason=interrupted complete=false\n`,
          "utf8",
        );
      } catch {
        // ignore
      }
      const bytes = statSync(logPath).size;
      const sealed: ConsoleManifest = {
        ...manifest,
        reason: "interrupted",
        complete: false,
        capturing: false,
        finalClosed: true,
        bytes,
        updatedAt: Date.now(),
      };
      buildBundleOnDisk(roomId, messageId, sealed);
      try {
        writeFileSync(manifestPathFor(roomId, messageId), `${JSON.stringify(sealed, null, 2)}\n`, "utf8");
      } catch {
        // ignore
      }
      await updateHistoryConsoleLog(roomId, messageId, {
        file: `${messageId}.log`,
        bytes,
        complete: false,
        reason: "interrupted",
        capturing: false,
      }).catch(() => false);
      recovered += 1;
      console.log(`[console] recovered interrupted capture room=${roomId} message=${messageId} bytes=${bytes}`);
    }
  }
  return recovered;
}
