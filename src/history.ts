import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { config } from "./config.js";

export const HISTORY_PAGE = 40;
export const HISTORY_PAGE_MAX = 80;

/** Pointer to the per-turn full console capture (see console-recorder.ts). */
export type ConsoleLogMeta = {
  /** Log file name inside data/rooms/<roomId>/console/. */
  file: string;
  bytes: number;
  /** True when capture covered the whole turn (incl. background tail). */
  complete: boolean;
  /** Why capture stopped: stable+grace, released, shell-background, timeout… */
  reason: string;
  /** True while the post-turn background tail is still capturing. */
  capturing: boolean;
};

export type RunState =
  | "enviando"
  | "recebida"
  | "em_execucao"
  | "recebendo_resposta"
  | "finalizando"
  | "reconectando"
  | "concluida"
  | "falha"
  | "interrompida"
  | "aguardando_reconciliacao";

export const RUN_FINAL_STATES: RunState[] = ["concluida", "falha", "interrompida", "aguardando_reconciliacao"];

export type RunFileEvidence = {
  path: string;
  name: string;
  /** criado/modificado vêm de ferramenta real (edit); mencionado = só citado no texto. */
  action: "criado" | "modificado" | "mencionado";
  confirmed: boolean;
  size: number | null;
  mtimeMs: number | null;
  tool?: string;
  at: number;
};

export type RunStep = {
  kind: "test" | "commit" | "push" | "deploy" | "shell" | "tool";
  /** All stages detected in a compound shell command (kind = primary). */
  stages?: Array<RunStep["kind"]>;
  label: string;
  command?: string;
  tool?: string;
  callId?: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
};

/** Per-turn execution record (SDK run lifecycle + evidence). */
export type RunReconnect = {
  at: number;
  /** 1-based attempt number (SDK transport retry or bridge resumeTurn). */
  attempt: number;
  source: "sdk" | "resumeTurn";
  /** sdk: "reconnecting" | "connected"; resumeTurn: "retry" | "resumed" | "gave_up". */
  phase: string;
  runId?: string;
  reason?: string;
};

export type RunRecord = {
  agentId?: string;
  runId?: string;
  /** Every SDK run of this turn (resumeTurn starts a new one). */
  runIds?: string[];
  reconnects?: RunReconnect[];
  /** daemon: model key that produced the reply, and every route tried. */
  model?: string;
  modelsUsed?: string[];
  /** Who stopped the turn ("Parar") and when; set only on interrupted runs. */
  stoppedBy?: { name: string; at: number };
  /** State to return to once a reconnection succeeds. */
  stateBeforeReconnect?: RunState;
  state: RunState;
  states: Array<{ state: RunState; at: number }>;
  sentAt: number;
  firstTokenAt?: number;
  lastEventAt?: number;
  completedAt?: number;
  /** Chars streamed from the agent. */
  chars: number;
  /** Number of text blocks/chunks streamed. */
  blocks: number;
  /** Chars of the canonical final result (SDK run.wait() / stored text). */
  finalChars?: number;
  /** Chars read back from disk after persisting. */
  diskChars?: number;
  integrity: "ok" | "mismatch" | "pending" | "unknown";
  files: RunFileEvidence[];
  steps: RunStep[];
  resultKind?: string;
  error?: string;
};

/**
 * Light copy of a run for history/snapshot payloads: drops the per-file and
 * per-step lists (the bulk of the record) and keeps their counts. The full
 * record is served on demand by GET /api/run when the panel is opened.
 */
export function slimRun(run: RunRecord): RunRecord & { slim: true; filesCount: number; stepsCount: number } {
  const { files, steps, ...rest } = run;
  return {
    ...rest,
    files: [],
    steps: [],
    slim: true,
    filesCount: files?.length ?? 0,
    stepsCount: steps?.length ?? 0,
  };
}

/** New message objects with slim runs (never mutates the cached history). */
export function withSlimRuns(messages: HistoryMessage[]): HistoryMessage[] {
  return messages.map((m) => (m.run ? { ...m, run: slimRun(m.run) } : m));
}

export type HistoryMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  displayName?: string;
  clientId?: string;
  createdAt: number;
  completedAt?: number;
  durationMs?: number;
  startedBy?: string;
  status?: string;
  artifactPaths?: string[];
  consoleLog?: ConsoleLogMeta;
  run?: RunRecord;
};

/** Progressive snapshot of an in-flight run: data/rooms/<room>/runs/<id>.json */
export type RunProgressFile = {
  id: string;
  roomId: string;
  role: "assistant";
  text: string;
  createdAt: number;
  startedBy?: string;
  run: RunRecord;
};

export function runsDir(roomId: string): string {
  return join(config.dataDir, "rooms", roomId, "runs");
}

export function runFileFor(roomId: string, messageId: string): string {
  return join(runsDir(roomId), `${basename(messageId)}.json`);
}

export function newRunRecord(sentAt: number): RunRecord {
  return {
    state: "enviando",
    states: [{ state: "enviando", at: sentAt }],
    sentAt,
    chars: 0,
    blocks: 0,
    integrity: "pending",
    files: [],
    steps: [],
  };
}

const RUN_LOCKED_STATES: RunState[] = ["concluida", "falha", "interrompida"];

const RECONNECTABLE_FROM: RunState[] = ["recebida", "em_execucao", "recebendo_resposta", "finalizando"];

export function setRunState(run: RunRecord, state: RunState, at = Date.now()): void {
  run.lastEventAt = at;
  if (run.state === state) return;
  if (state === "reconectando") {
    if (!RECONNECTABLE_FROM.includes(run.state)) return;
    run.stateBeforeReconnect = run.state;
  } else if (run.state === "reconectando" && !RUN_LOCKED_STATES.includes(state)) {
    // Back from a reconnect: any live state is fine.
    run.stateBeforeReconnect = undefined;
  }
  // Terminal states are locked; aguardando_reconciliacao may still resolve
  // to a final state (CDP tail). Everything else is driven by real events.
  if (RUN_LOCKED_STATES.includes(run.state)) return;
  if (run.state === "aguardando_reconciliacao" && state !== "aguardando_reconciliacao" &&
      !RUN_LOCKED_STATES.includes(state)) return;
  run.state = state;
  run.states.push({ state, at });
}

const runSaveChains = new Map<string, Promise<void>>();

/** Atomic write (unique tmp + rename), serialized per run file. */
export function saveRunProgress(
  roomId: string,
  progress: Omit<RunProgressFile, "roomId">,
): Promise<void> {
  const path = runFileFor(roomId, progress.id);
  const prev = runSaveChains.get(path) ?? Promise.resolve();
  const next = prev.then(async () => {
    const dir = runsDir(roomId);
    await mkdir(dir, { recursive: true });
    const tmp = `${path}.tmp-${randomUUID()}`;
    await writeFile(tmp, JSON.stringify({ ...progress, roomId }), "utf8");
    await rename(tmp, path);
  });
  // Keep the chain alive after failures without unhandled rejections.
  runSaveChains.set(path, next.catch(() => undefined));
  return next;
}

export async function loadRunProgress(roomId: string, messageId: string): Promise<RunProgressFile | null> {
  try {
    const parsed = JSON.parse(await readFile(runFileFor(roomId, messageId), "utf8")) as RunProgressFile;
    if (parsed && typeof parsed.id === "string" && typeof parsed.text === "string" && parsed.run) return parsed;
  } catch {
    // no progress file
  }
  return null;
}

export async function listRunProgress(roomId: string): Promise<RunProgressFile[]> {
  let names: string[];
  try {
    names = await readdir(runsDir(roomId));
  } catch {
    return [];
  }
  const out: RunProgressFile[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const loaded = await loadRunProgress(roomId, name.slice(0, -".json".length));
    if (loaded) out.push(loaded);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export type HistoryPage = {
  messages: HistoryMessage[];
  hasMore: boolean;
};

const caches = new Map<string, HistoryMessage[]>();

export function historyFile(roomId: string): string {
  return join(config.dataDir, "rooms", roomId, "history.jsonl");
}

export async function migrateLegacyHistory(): Promise<void> {
  const dest = historyFile("geral");
  try {
    await readFile(dest, "utf8");
    return;
  } catch {
    // not migrated yet
  }
  try {
    await mkdir(dirname(dest), { recursive: true });
    await rename(config.historyPath, dest);
    console.log("[history] migrated legacy transcript to the general tab");
  } catch {
    // no legacy file
  }
}

function clampLimit(limit: number | undefined): number {
  const n = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : HISTORY_PAGE;
  return Math.min(HISTORY_PAGE_MAX, Math.max(1, n));
}

async function loadAllHistory(roomId: string): Promise<HistoryMessage[]> {
  const cached = caches.get(roomId);
  if (cached) return cached;
  try {
    const raw = await readFile(historyFile(roomId), "utf8");
    const lines = raw.split("\n").filter((l) => l.trim());
    const messages: HistoryMessage[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as HistoryMessage;
        if (parsed && typeof parsed.id === "string" && typeof parsed.text === "string") {
          messages.push(parsed);
        }
      } catch {
        // skip bad lines
      }
    }
    caches.set(roomId, messages);
    return messages;
  } catch {
    const empty: HistoryMessage[] = [];
    caches.set(roomId, empty);
    return empty;
  }
}

async function rewriteHistoryFile(roomId: string, messages: HistoryMessage[]): Promise<void> {
  const path = historyFile(roomId);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomUUID()}`;
  await writeFile(tmp, messages.map((m) => `${JSON.stringify(m)}\n`).join(""), "utf8");
  await rename(tmp, path);
  caches.set(roomId, messages);
}

/**
 * The runs/<id>.json file is the canonical RunRecord store (written
 * atomically and serialized). Join it onto page messages so history.jsonl
 * never needs a full rewrite just for run metadata. Falls back to any run
 * embedded in the history line itself.
 */
async function attachRunsFromDisk(roomId: string, messages: HistoryMessage[]): Promise<void> {
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const progress = await loadRunProgress(roomId, m.id);
    if (progress) m.run = progress.run;
  }
}

export async function loadHistoryPage(
  roomId: string,
  opts: {
    limit?: number;
    beforeId?: string;
  } = {},
): Promise<HistoryPage | { error: "unknown_before" }> {
  const limit = clampLimit(opts.limit);
  const all = await loadAllHistory(roomId);
  const beforeId = opts.beforeId?.trim() || "";

  if (beforeId) {
    const index = all.findIndex((message) => message.id === beforeId);
    if (index < 0) return { error: "unknown_before" };
    const start = Math.max(0, index - limit);
    const slice = all.slice(start, index);
    await attachRunsFromDisk(roomId, slice);
    return {
      messages: slice,
      hasMore: start > 0,
    };
  }

  const start = Math.max(0, all.length - limit);
  const slice = all.slice(start);
  await attachRunsFromDisk(roomId, slice);
  return {
    messages: slice,
    hasMore: start > 0,
  };
}

export async function loadHistory(roomId: string, limit = HISTORY_PAGE): Promise<HistoryMessage[]> {
  const page = await loadHistoryPage(roomId, { limit });
  if ("error" in page) return [];
  return page.messages;
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
}

/** Roll back a failed append so a half-written line cannot stick to the next one. */
async function rollbackAppend(path: string, size: number): Promise<void> {
  try {
    await truncate(path, size);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export async function appendHistory(roomId: string, message: HistoryMessage): Promise<void> {
  const path = historyFile(roomId);
  await mkdir(dirname(path), { recursive: true });
  let sizeBefore = await fileSize(path);
  if (sizeBefore > 0) {
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(1);
      await fh.read(buf, 0, 1, sizeBefore - 1);
      if (buf[0] !== 0x0a) {
        try {
          await appendFile(path, "\n", "utf8");
        } catch (err) {
          await rollbackAppend(path, sizeBefore);
          throw err;
        }
        sizeBefore += 1;
      }
    } finally {
      await fh.close();
    }
  }
  try {
    await appendFile(path, `${JSON.stringify(message)}\n`, "utf8");
  } catch (err) {
    await rollbackAppend(path, sizeBefore);
    throw err;
  }
  const cache = caches.get(roomId);
  if (cache) cache.push(message);
}

/** Wipe the Bridge room transcript only. Does not touch the Cursor IDE chat. */
export async function clearHistory(roomId: string): Promise<void> {
  const path = historyFile(roomId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "", "utf8");
  caches.set(roomId, []);
  try {
    const names = await readdir(runsDir(roomId));
    await Promise.all(
      names.filter((n) => n.endsWith(".json")).map((n) => rm(join(runsDir(roomId), n), { force: true })),
    );
  } catch {
    // no runs dir yet
  }
}

/** Patch the consoleLog pointer of one stored message (post-turn tail end). */
export async function updateHistoryConsoleLog(
  roomId: string,
  id: string,
  meta: ConsoleLogMeta,
): Promise<boolean> {
  const messages = await loadAllHistory(roomId);
  const found = messages.find((m) => m.id === id);
  if (!found) return false;
  found.consoleLog = meta;
  await rewriteHistoryFile(roomId, messages);
  return true;
}

/** Replace one stored message's text (post-turn tail captured a later reply). */
export async function updateHistoryMessageText(
  roomId: string,
  id: string,
  text: string,
): Promise<boolean> {
  const messages = await loadAllHistory(roomId);
  const found = messages.find((m) => m.id === id);
  if (!found) return false;
  found.text = text;
  await rewriteHistoryFile(roomId, messages);
  return true;
}

/** Patch the run record (and optionally text) of one stored message. */
export async function updateHistoryRun(
  roomId: string,
  id: string,
  run: RunRecord,
  text?: string,
): Promise<boolean> {
  const messages = await loadAllHistory(roomId);
  const found = messages.find((m) => m.id === id);
  if (!found) return false;
  found.run = run;
  if (typeof text === "string") found.text = text;
  await rewriteHistoryFile(roomId, messages);
  return true;
}

/**
 * Boot reconciliation: a progress file without a final state means the
 * process died mid-turn. Move it to awaiting-reconciliation and put the
 * partial reply into history (once). Returns how many were reconciled.
 */
export async function reconcileInterruptedRunsForRoom(roomId: string): Promise<number> {
  const progress = await listRunProgress(roomId);
  if (!progress.length) return 0;
  const messages = await loadAllHistory(roomId);
  const known = new Set(messages.map((m) => m.id));
  let count = 0;
  for (const item of progress) {
    if (RUN_FINAL_STATES.includes(item.run.state)) continue;
    const run = item.run;
    setRunState(run, "aguardando_reconciliacao");
    run.completedAt = run.lastEventAt ?? run.sentAt;
    run.integrity = "unknown";
    run.finalChars = item.text.length;
    const message: HistoryMessage = {
      id: item.id,
      role: "assistant",
      text: item.text,
      createdAt: item.createdAt,
      completedAt: run.completedAt,
      durationMs: Math.max(0, run.completedAt - item.createdAt),
      startedBy: item.startedBy,
      status: "aguardando_reconciliacao",
      run,
    };
    const existing = messages.find((m) => m.id === item.id);
    if (existing) {
      // Never downgrade a finished message, never replace its canonical
      // text with the (often longer, preamble-carrying) stream text. The
      // runfile store is joined onto the stub at read time, so just make
      // the file agree with the finished record and move on.
      const existingRun = existing.run;
      if (existingRun && RUN_FINAL_STATES.includes(existingRun.state)) {
        await saveRunProgress(roomId, { ...item, text: existing.text, run: existingRun }).catch(
          () => undefined,
        );
        continue;
      }
      await saveRunProgress(roomId, { ...item, text: existing.text, run }).catch(() => undefined);
      continue;
    }
    if (!item.text && !run.files.length && !run.steps.length) {
      // Turn died before producing anything: do not resurrect an empty bubble.
      await saveRunProgress(roomId, { ...item, text: item.text, run }).catch(() => undefined);
      continue;
    }
    await appendHistory(roomId, message);
    known.add(item.id);
    count++;
    console.log(
      `[run] reconciled room=${roomId} messageId=${item.id} runId=${run.runId ?? "-"} chars=${item.text.length}`,
    );
    await saveRunProgress(roomId, { ...item, text: item.text, run }).catch(() => undefined);
  }
  return count;
}

/** Remove one Bridge message. Does not touch the Cursor IDE chat. */
export async function deleteHistoryMessage(
  roomId: string,
  id: string,
): Promise<{ ok: true; message: HistoryMessage } | { ok: false }> {
  const messages = await loadAllHistory(roomId);
  const index = messages.findIndex((m) => m.id === id);
  if (index < 0) return { ok: false };
  const [message] = messages.splice(index, 1);
  await rm(runFileFor(roomId, id), { force: true }).catch(() => undefined);
  await rewriteHistoryFile(roomId, messages);
  return { ok: true, message };
}
