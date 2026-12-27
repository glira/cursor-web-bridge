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
import { join } from "node:path";
import { config } from "./config.js";
import { appendHistory, updateHistoryConsoleLog, type ConsoleLogMeta } from "./history.js";
import { maskModelText } from "./model-mask.js";
import type { ConsoleChunk, ConsoleRecorderLike } from "./types.js";

/**
 * Per-turn full console capture.
 *
 * One recorder per assistant message appends to
 * data/rooms/<roomId>/console/<messageId>.log (fsynced ~1s) so the output
 * survives a bridge crash, and keeps <messageId>.final-answer.txt (the
 * canonical reply) next to it. The .log is served inline as text in the
 * browser (no download, no zip bundle). The .log is an append-only event
 * timeline (audit);
 * final-answer.txt is the canonical reply text after assistant-replace
 * rewrites, matching the chat bubble. The manifest declares coverage
 * (which sources were actually observed) and gaps instead of failing
 * silently.
 */

export type ConsoleGap = { start: number; end: number; kind: string };

/**
 * Honest coverage declaration: which sources were actually observed during
 * the turn, instead of claiming integral capture the bridge cannot prove.
 * `tool_stdout_dom` only covers text scraped from DOM tool cards; Cursor
 * agent Shell stdout is not exposed there in full.
 */
export type ConsoleCoverage = {
  assistant_final: { status: "observed" | "not_observed"; bytes: number };
  assistant_replacements: number;
  activity: "observed" | "not_observed";
  terminal_files: "observed" | "not_observed";
  agent_transcript: "observed" | "not_observed";
  tool_stdout_dom: "observed" | "not_observed";
  tail_reason: string;
};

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
  coverage?: ConsoleCoverage;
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

function transcriptCopyFor(roomId: string, messageId: string): string {
  return join(consoleDirFor(roomId), `${messageId}.transcript.jsonl`);
}

function finalAnswerPathFor(roomId: string, messageId: string): string {
  return join(consoleDirFor(roomId), `${messageId}.final-answer.txt`);
}

function hasSourcePrefix(sources: Record<string, number>, prefix: string): boolean {
  return Object.keys(sources).some((k) => k.startsWith(prefix) && (sources[k] || 0) > 0);
}

export function buildCoverage(input: {
  finalBytes: number;
  replacements: number;
  sources: Record<string, number>;
  terminalFiles: number;
  transcript: string | null;
  reason: string;
}): ConsoleCoverage {
  return {
    assistant_final: {
      status: input.finalBytes > 0 ? "observed" : "not_observed",
      bytes: input.finalBytes,
    },
    assistant_replacements: input.replacements,
    activity: (input.sources["activity"] || 0) > 0 ? "observed" : "not_observed",
    terminal_files:
      input.terminalFiles > 0 || hasSourcePrefix(input.sources, "terminal:")
        ? "observed"
        : "not_observed",
    agent_transcript: input.transcript ? "observed" : "not_observed",
    tool_stdout_dom: hasSourcePrefix(input.sources, "dom:") ? "observed" : "not_observed",
    tail_reason: input.reason,
  };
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
  private finalAnswer = "";
  private assistantReplacements = 0;
  private lastFinalWriteAt = 0;

  constructor(opts: { roomId: string; messageId: string; folder: string; startedAt: number }) {
    this.roomId = opts.roomId;
    this.messageId = opts.messageId;
    this.folder = opts.folder;
    this.startedAt = opts.startedAt;
    mkdirSync(consoleDirFor(this.roomId), { recursive: true });
    const logPath = logPathFor(this.roomId, this.messageId);
    this.bytes = existsSync(logPath) ? statSync(logPath).size : 0;
    this.fd = openSync(logPath, "a");
    try {
      this.finalAnswer = readFileSync(finalAnswerPathFor(this.roomId, this.messageId), "utf8");
    } catch {
      // no prior canonical answer file for this message
    }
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
      // Token stream: raw in the timeline (no per-chunk header) AND appended
      // to the canonical final answer, like the chat bubble.
      this.finalAnswer += text;
      this.writePayload(kind, text);
      this.flushFinalAnswer(false);
      return;
    }
    if (kind === "assistant-replace") {
      // Cursor rewrote the reply: the replacement text IS the whole answer
      // so far, not an append. The timeline keeps it as a distinct audit
      // event; the canonical final-answer file is replaced wholesale.
      this.finalAnswer = text;
      this.assistantReplacements += 1;
      const body = text.endsWith("\n") ? text : `${text}\n`;
      this.writePayload(kind, `\n[${new Date().toISOString()}] [assistant-replace]\n${body}`);
      this.flushFinalAnswer(true);
      return;
    }
    // Users download this log: never expose the real model/route.
    const masked = maskModelText(text);
    const body = masked.endsWith("\n") ? masked : `${masked}\n`;
    this.writePayload(kind, `\n[${new Date().toISOString()}] [${kind}]\n${body}`);
  }

  private flushFinalAnswer(force: boolean): void {
    if (this.finalClosed && !force) return;
    const now = Date.now();
    if (!force && now - this.lastFinalWriteAt < 1000) return;
    this.lastFinalWriteAt = now;
    const path = finalAnswerPathFor(this.roomId, this.messageId);
    try {
      writeFileSync(path, this.finalAnswer, "utf8");
      const fh = openSync(path, "r");
      try {
        fsyncSync(fh);
      } catch {
        // ignore
      }
      closeSync(fh);
    } catch {
      // advisory; the .log timeline remains the audit trail
    }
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

  /**
   * Assistant text blocks of THIS turn read back from the copied transcript:
   * everything after the user row matching the prompt hint (or the last user
   * row), until the next user row or turn_ended. Fallback for when the DOM
   * no longer shows the reply (virtualized list, window reopened).
   */
  assistantTextFromTranscript(promptHint?: string): string | null {
    const copyPath = transcriptCopyFor(this.roomId, this.messageId);
    const path = existsSync(copyPath) ? copyPath : this.transcriptSource;
    if (!path) return null;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return null;
    }
    const rowText = (row: Record<string, unknown>): string => {
      const content = (row.message as { content?: unknown })?.content;
      if (!Array.isArray(content)) return "";
      return content
        .map((c) => {
          const block = c as { type?: string; text?: string };
          return block.type === "text" && typeof block.text === "string" ? block.text : "";
        })
        .filter(Boolean)
        .join("\n\n");
    };
    const normalize = (s: string) => s.replace(/\s+/g, " ").trim();
    const hint = promptHint ? normalize(promptHint).slice(0, 80) : "";
    let start = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].role !== "user") continue;
      if (hint && !normalize(rowText(rows[i])).includes(hint)) continue;
      start = i;
      break;
    }
    if (start < 0) return null;
    const texts: string[] = [];
    for (let i = start + 1; i < rows.length; i++) {
      const row = rows[i];
      if (row.role === "user") break;
      if (row.type === "turn_ended") break;
      const text = rowText(row).trim();
      if (text) texts.push(text);
    }
    const joined = texts.join("\n\n").trim();
    return joined || null;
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
      coverage: buildCoverage({
        finalBytes: Buffer.byteLength(this.finalAnswer, "utf8"),
        replacements: this.assistantReplacements,
        sources: this.sources,
        terminalFiles: this.touchedTerminals.size,
        transcript: this.transcriptSource,
        reason: this.reason,
      }),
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

  /** End-of-turn seal: footer + canonical answer flush. capturing=true keeps the tail open. */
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
    this.flushFinalAnswer(true);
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
    this.flushFinalAnswer(true);
    this.finalClosed = true;
    try {
      closeSync(this.fd);
    } catch {
      // ignore
    }
    this.writeManifest();
    return this.meta();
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
  /** true: serve inline as a browser text page; false: attachment download. */
  inline: boolean;
};

export function resolveConsoleDownload(
  roomId: string,
  messageId: string,
  format: "log" | "zip" | "answer",
): ConsoleDownload | null {
  if (!isSafeConsoleId(roomId) || !isSafeConsoleId(messageId)) return null;
  const logPath = logPathFor(roomId, messageId);
  if (!existsSync(logPath)) return null;
  const logDownload: ConsoleDownload = {
    path: logPath,
    downloadName: `console-${messageId}.log`,
    contentType: "text/plain; charset=utf-8",
    inline: true,
  };
  if (format === "log") return logDownload;
  if (format === "answer") {
    // Only what Cursor displayed as its reply (canonical final-answer.txt),
    // as a .md file to forward elsewhere — no status/activity/terminal noise.
    const answerPath = finalAnswerPathFor(roomId, messageId);
    try {
      if (existsSync(answerPath) && statSync(answerPath).size > 0) {
        return {
          path: answerPath,
          downloadName: `${messageId}-resposta.md`,
          contentType: "text/markdown; charset=utf-8",
          inline: false,
        };
      }
    } catch {
      // fall through to the detailed log
    }
    return logDownload;
  }
  // Legacy zip (compat with URLs/artifacts from older builds): served only
  // when a bundle built back then still exists on disk. New captures do not
  // generate zips; missing bundles fall back to the inline log.
  const zipPath = zipPathFor(roomId, messageId);
  if (existsSync(zipPath)) {
    return {
      path: zipPath,
      downloadName: `console-${messageId}.zip`,
      contentType: "application/zip",
      inline: false,
    };
  }
  return logDownload;
}

export function removeConsole(roomId: string, messageId: string): void {
  if (!isSafeConsoleId(roomId) || !isSafeConsoleId(messageId)) return;
  const dir = consoleDirFor(roomId);
  rmSync(logPathFor(roomId, messageId), { force: true });
  rmSync(zipPathFor(roomId, messageId), { force: true });
  rmSync(manifestPathFor(roomId, messageId), { force: true });
  rmSync(transcriptCopyFor(roomId, messageId), { force: true });
  rmSync(finalAnswerPathFor(roomId, messageId), { force: true });
  rmSync(join(dir, `${messageId}.bundle`), { recursive: true, force: true });
}

export function clearConsoles(roomId: string): void {
  if (!isSafeConsoleId(roomId)) return;
  rmSync(consoleDirFor(roomId), { recursive: true, force: true });
}

/**
 * Boot recovery: logs whose turn never sealed (bridge crashed mid-turn) are
 * closed as interrupted and pointed to from room history again.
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
      const finalPath = finalAnswerPathFor(roomId, messageId);
      let finalBytes = 0;
      try {
        finalBytes = existsSync(finalPath) ? statSync(finalPath).size : 0;
      } catch {
        // ignore
      }
      const sealed: ConsoleManifest = {
        ...manifest,
        reason: "interrupted",
        complete: false,
        capturing: false,
        finalClosed: true,
        bytes,
        coverage:
          manifest.coverage ??
          buildCoverage({
            finalBytes,
            replacements: (manifest.sources?.["assistant-replace"] || 0) > 0 ? 1 : 0,
            sources: manifest.sources || {},
            terminalFiles: (manifest.terminals || []).length,
            transcript: manifest.transcript,
            reason: "interrupted",
          }),
        updatedAt: Date.now(),
      };
      try {
        writeFileSync(manifestPathFor(roomId, messageId), `${JSON.stringify(sealed, null, 2)}\n`, "utf8");
      } catch {
        // ignore
      }
      const pointed = await updateHistoryConsoleLog(roomId, messageId, {
        file: `${messageId}.log`,
        bytes,
        complete: false,
        reason: "interrupted",
        capturing: false,
      }).catch(() => false);
      if (!pointed) {
        // The turn died before its assistant bubble was saved (e.g. bridge
        // restart mid-run in SDK mode). Recreate the bubble as interrupted
        // with whatever partial reply the recorder captured, so the user
        // sees the partial output instead of nothing.
        let partialText = "";
        try {
          if (existsSync(finalPath)) {
            partialText = readFileSync(finalPath, "utf8").slice(0, 200_000);
          }
        } catch {
          // ignore
        }
        await appendHistory(roomId, {
          id: messageId,
          role: "assistant",
          text: partialText,
          createdAt: manifest.startedAt,
          completedAt: Date.now(),
          durationMs: Math.max(0, Date.now() - manifest.startedAt),
          status: "interrupted",
          consoleLog: {
            file: `${messageId}.log`,
            bytes,
            complete: false,
            reason: "interrupted",
            capturing: false,
          },
        }).catch(() => undefined);
      }
      recovered += 1;
      console.log(`[console] recovered interrupted capture room=${roomId} message=${messageId} bytes=${bytes}`);
    }
  }
  return recovered;
}
