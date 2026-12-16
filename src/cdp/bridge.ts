import { config } from "../config.js";
import type {
  ConsoleRecorderLike,
  PendingDecision,
  StreamHandlers,
} from "../types.js";
import { CdpClient, CdpClosedError, CdpTimeoutError } from "./client.js";
import { DECISION_HELPERS_JS, type ClickDecisionResult } from "./decision-dom.js";

const CHAT_INPUT_SELECTORS = [
  "#workbench\\.parts\\.auxiliarybar [contenteditable='true']",
  ".composer-bar [contenteditable='true']",
  ".aislash-editor-input",
  "[contenteditable='true']",
];

/** How many unchanged polls before we even start the post-idle grace window. */
const STABLE_TICKS_REQUIRED = 5;

function activitySignature(lines: string[]): string {
  if (lines.length === 0) return "";
  return `${lines.length}\n${lines[lines.length - 1]}`;
}

type CdpTarget = {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
};

type ChatSnapshot = {
  humanCount: number;
  assistantTexts: string[];
  lastHuman: string;
  /** Alias of agentRunning, kept for existing callers. */
  generating: boolean;
  /** Composer Stop visible (agent still working). */
  agentRunning: boolean;
  /** A shell/tool command Stop ("Stop command") is visible in the chat. */
  shellRunning: boolean;
  /** Historical tool/status lines for the activity strip (may linger in DOM). */
  activityLines: string[];
  /** True only for live-in-progress signals — drives turn end. */
  liveWorking: boolean;
  pendingDecision: PendingDecision | null;
};

type ClickWaiter = {
  optionId: string;
  resolve: (result: ClickDecisionResult) => void;
};

type TurnSlot = { active: boolean; waiter: ClickWaiter | null; releaseRequested: boolean };

const turnSlots = new Map<string, TurnSlot>();

function turnSlot(key: string): TurnSlot {
  let slot = turnSlots.get(key);
  if (!slot) {
    slot = { active: false, waiter: null, releaseRequested: false };
    turnSlots.set(key, slot);
  }
  return slot;
}

/**
 * Ask the running turn for this window to stop being watched and release the
 * room console. Does not click Stop in Cursor; the agent may keep working
 * there, the bridge just stops holding the room busy.
 */
export function requestTurnRelease(needle: string): boolean {
  const slot = turnSlot(needle);
  if (!slot.active) return false;
  slot.releaseRequested = true;
  return true;
}

function decisionKey(decision: PendingDecision | null): string {
  if (!decision) return "";
  return JSON.stringify({
    kind: decision.kind,
    prompt: decision.prompt,
    options: decision.options,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function activityKey(lines: string[]): string {
  return lines.join("\n");
}

async function listTargets(cdpHttpUrl: string): Promise<CdpTarget[]> {
  const res = await fetch(`${cdpHttpUrl.replace(/\/$/, "")}/json`);
  if (!res.ok) throw new Error(`CDP /json failed: HTTP ${res.status}`);
  return (await res.json()) as CdpTarget[];
}

function listWorkbenchPages(targets: CdpTarget[]): CdpTarget[] {
  return targets.filter(
    (t) =>
      t.type === "page" &&
      t.webSocketDebuggerUrl &&
      (t.url || "").includes("workbench") &&
      !/^Cursor Agents$/i.test(t.title || ""),
  );
}

function titleHasFolder(title: string | undefined, folderName: string): boolean {
  if (!folderName) return false;
  const want = folderName.toLowerCase();
  const parts = (title || "")
    .toLowerCase()
    .split(/\s+-\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.includes(want);
}

async function readWorkspaceHint(client: CdpClient): Promise<string> {
  try {
    return await client.evaluate<string>(`document.title || ''`);
  } catch {
    return "";
  }
}

async function pickWorkbenchTarget(
  targets: CdpTarget[],
  needle: string,
): Promise<{
  target: CdpTarget;
  windows: Array<{ title?: string; id: string; matched: boolean }>;
  matchMode: "title" | "fallback";
}> {
  const workbench = listWorkbenchPages(targets);
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const needleName = needle || config.cursorCdpTarget;
  const cwdHint = basenameHint(config.cursorCwd);

  const windows = (workbench.length ? workbench : pages).map((t) => ({
    title: t.title,
    id: t.id,
    matched: titleHasFolder(t.title, needleName) || titleHasFolder(t.title, cwdHint),
  }));

  const byTitle =
    workbench.find((t) => titleHasFolder(t.title, needleName)) ||
    workbench.find((t) => titleHasFolder(t.title, cwdHint));

  if (byTitle) {
    return { target: byTitle, windows, matchMode: "title" };
  }

  for (const candidate of workbench) {
    const client = new CdpClient();
    try {
      await client.connect(candidate.webSocketDebuggerUrl!);
      await client.send("Runtime.enable");
      const hint = (await readWorkspaceHint(client)).toLowerCase();
      if (titleHasFolder(hint, needleName) || titleHasFolder(hint, cwdHint)) {
        client.disconnect();
        return {
          target: candidate,
          windows: windows.map((w) =>
            w.id === candidate.id ? { ...w, matched: true, title: candidate.title } : w,
          ),
          matchMode: "title",
        };
      }
    } catch {
      // try next
    } finally {
      client.disconnect();
    }
  }

  const preferred = workbench[0] || pages[0];
  if (!preferred?.webSocketDebuggerUrl) {
    throw new Error(
      "No Cursor window found on CDP. Open Cursor with --remote-debugging-port=9222.",
    );
  }

  if (needleName && workbench.length > 0) {
    const open = windows.map((w) => w.title || w.id).join(" | ");
    throw new Error(
      `Project window "${needleName}" was not found on CDP. ` +
        `Open the project folder in a Cursor window (File → New Window → Open Folder). ` +
        `Windows now: ${open || "(none)"}`,
    );
  }

  return { target: preferred, windows, matchMode: "fallback" };
}

function basenameHint(cwd: string): string {
  const parts = cwd.replace(/\/+$/, "").split("/");
  return (parts[parts.length - 1] || "").toLowerCase();
}

/**
 * In-page DOM -> markdown serializer for assistant bubbles. `innerText`
 * strips the very formatting the user sees in Cursor (**bold**, code fences,
 * ordered-list numbering), so bubbles fed from the DOM looked broken.
 * Unknown elements degrade to their text. Evaluated inside the page; the
 * fence marker is built from char codes to keep this TS template simple.
 */
const DOM_MARKDOWN_JS = `
function __mdFence() { return String.fromCharCode(96, 96, 96); }
function __mdInline(node) {
  let out = '';
  for (const child of node.childNodes) {
    if (child.nodeType === 3) { out += child.textContent || ''; continue; }
    if (child.nodeType !== 1) continue;
    const tag = child.tagName.toLowerCase();
    if (tag === 'br') { out += '  \\n'; continue; }
    if (tag === 'strong' || tag === 'b') {
      const inner = __mdInline(child).trim();
      if (inner) out += '**' + inner + '**';
      continue;
    }
    if (tag === 'em' || tag === 'i') {
      const inner = __mdInline(child).trim();
      if (inner) out += '_' + inner + '_';
      continue;
    }
    if (tag === 'code') {
      const inner = (child.innerText || child.textContent || '').replace(/\\n/g, ' ');
      if (inner) out += String.fromCharCode(96) + inner.split(String.fromCharCode(96)).join(String.fromCharCode(92) + String.fromCharCode(96)) + String.fromCharCode(96);
      continue;
    }
    if (tag === 'a') {
      const href = child.getAttribute('href') || '';
      const inner = __mdInline(child).trim();
      out += /^https?:\\/\\//i.test(href) && inner ? '[' + inner + '](' + href + ')' : inner;
      continue;
    }
    out += __mdInline(child);
  }
  return out;
}
function __mdCodeBlock(pre) {
  const code = pre.querySelector('code');
  const cls = ((code && code.className) || '') + ' ' + (pre.className || '');
  const m = cls.match(/language-([\\w-]+)/);
  const lang = m ? m[1] : '';
  const text = ((code || pre).innerText || '').replace(/\\n$/, '');
  return __mdFence() + lang + '\\n' + text + '\\n' + __mdFence();
}
function __mdList(list, indent) {
  const ordered = list.tagName.toLowerCase() === 'ol';
  let start = ordered ? (parseInt(list.getAttribute('start') || '1', 10) || 1) : 0;
  const pad = ' '.repeat(indent);
  const contPad = ' '.repeat(indent + 2);
  const lines = [];
  const items = [...list.children].filter((c) => c.tagName && c.tagName.toLowerCase() === 'li');
  items.forEach((li, i) => {
    const marker = ordered ? (start + i) + '. ' : '- ';
    const nested = [];
    let text = '';
    for (const child of li.childNodes) {
      if (child.nodeType === 1 && /^(ul|ol)$/i.test(child.tagName)) { nested.push(child); continue; }
      if (child.nodeType === 3) { text += child.textContent || ''; continue; }
      if (child.nodeType === 1) text += __mdInline(child);
    }
    text = text.replace(/\\s+\\n/g, '\\n').trim();
    const bodyLines = text ? text.split('\\n') : [''];
    lines.push(pad + marker + bodyLines[0]);
    for (let k = 1; k < bodyLines.length; k++) lines.push(contPad + bodyLines[k]);
    for (const n of nested) lines.push(__mdList(n, indent + 2));
  });
  return lines.join('\\n');
}
function __mdTable(table) {
  const rows = [...table.querySelectorAll('tr')];
  if (!rows.length) return '';
  const cellText = (c) => __mdInline(c).replace(/\\s*\\n\\s*/g, ' ').replace(/\\|/g, '\\\\|').trim();
  const grid = rows.map((r) => [...r.children].filter((c) => /^(th|td)$/i.test(c.tagName)).map(cellText));
  const width = Math.max(...grid.map((r) => r.length), 1);
  const norm = (r) => { const a = r.slice(0, width); while (a.length < width) a.push(''); return a; };
  const head = norm(grid[0]);
  let out = '| ' + head.join(' | ') + ' |\\n| ' + head.map(() => '---').join(' | ') + ' |';
  for (const r of grid.slice(1)) out += '\\n| ' + norm(r).join(' | ') + ' |';
  return out;
}
function __mdBlocks(node) {
  const parts = [];
  let buf = '';
  const flush = () => { const t = buf.trim(); if (t) parts.push(t); buf = ''; };
  const blockTags = /^(h[1-6]|p|pre|ul|ol|table|blockquote|hr)$/i;
  for (const child of node.childNodes) {
    if (child.nodeType === 3) { buf += child.textContent || ''; continue; }
    if (child.nodeType !== 1) continue;
    const tag = child.tagName.toLowerCase();
    if (tag === 'br') { buf += '  \\n'; continue; }
    if (/^h[1-6]$/.test(tag)) {
      flush();
      const t = __mdInline(child).trim();
      if (t) parts.push('#'.repeat(Number(tag[1])) + ' ' + t);
      continue;
    }
    if (tag === 'p') {
      flush();
      const t = __mdInline(child).trim();
      if (t) parts.push(t);
      continue;
    }
    if (tag === 'pre') { flush(); parts.push(__mdCodeBlock(child)); continue; }
    if (tag === 'ul' || tag === 'ol') { flush(); parts.push(__mdList(child, 0)); continue; }
    if (tag === 'table') { flush(); const t = __mdTable(child); if (t) parts.push(t); continue; }
    if (tag === 'blockquote') {
      flush();
      const inner = __mdBlocks(child).join('\\n\\n');
      if (inner) parts.push(inner.split('\\n').map((l) => '> ' + l).join('\\n'));
      continue;
    }
    if (tag === 'hr') { flush(); parts.push('---'); continue; }
    if (blockTags.test(tag) || child.querySelector('p,ul,ol,pre,table,h1,h2,h3,h4,h5,h6,blockquote')) {
      flush();
      for (const p of __mdBlocks(child)) parts.push(p);
      continue;
    }
    buf += __mdInline(child);
  }
  flush();
  return parts;
}
function domToMarkdown(root) {
  try {
    return __mdBlocks(root).join('\\n\\n').trim();
  } catch (e) {
    return (root.innerText || '').trim();
  }
}
`;

async function connectToWorkbench(needle = config.cursorCdpTarget): Promise<{
  client: CdpClient;
  target: CdpTarget;
  windows: Array<{ title?: string; id: string; matched: boolean }>;
  matchMode: "title" | "fallback";
}> {
  const targets = await listTargets(config.cursorCdpUrl);
  const picked = await pickWorkbenchTarget(targets, needle);
  const client = new CdpClient();
  await client.connect(picked.target.webSocketDebuggerUrl!);
  await client.send("Runtime.enable");
  return { client, target: picked.target, windows: picked.windows, matchMode: picked.matchMode };
}

async function snapshotChat(client: CdpClient): Promise<ChatSnapshot> {
  return client.evaluate<ChatSnapshot>(
    "(() => {\n" +
      DECISION_HELPERS_JS +
      DOM_MARKDOWN_JS +
      `
    const humans = [...document.querySelectorAll('[data-message-role="human"]')];
    const assistants = [...document.querySelectorAll('[data-message-role="ai"][data-message-kind="assistant"]')];
    const stopEls = [...document.querySelectorAll('[aria-label*="Stop" i], [data-stop-button], .composer-stop-button')];
    function isShellStop(el) {
      const label = (el.getAttribute('aria-label') || '').trim().toLowerCase();
      const cls = typeof el.className === 'string' ? el.className : ((el.className && el.className.baseVal) || '');
      return label === 'stop command' || cls.includes('ui-shell-tool-call__glass-stop') || cls.includes('tool-call');
    }
    const shellRunning =
      !!document.querySelector('.ui-shell-tool-call__glass-stop') ||
      stopEls.some(isShellStop);
    const agentRunning =
      stopEls.some((el) => !isShellStop(el)) ||
      !!document.querySelector('.composer-stop-button') ||
      !!document.querySelector('[class*="generating"]') ||
      !!document.querySelector('[class*="stop-generating"]');
    const generating = agentRunning;

    // Historical / informational (shown in the panel; must NOT block turn end).
    const historyRe = /^(Exploring|Explored|Planning next moves|Thinking|Reading|Searching|Running|Wrote|Edited|Confirmando|Analisando|Considered|Grep|Shell|Query|Web search|Listed|Glob)/i;
    const raw = (document.body && document.body.innerText) ? document.body.innerText : '';
    const lines = raw.split('\\n').map((s) => s.trim()).filter(Boolean);
    const activityLines = [];
    const seen = new Set();
    for (let i = lines.length - 1; i >= 0 && activityLines.length < 12; i--) {
      const line = lines[i];
      if (line.length > 240) continue;
      const interesting =
        historyRe.test(line) ||
        line.startsWith('>_') ||
        /^\\d+\\s+(file|search|files|searches)/i.test(line);
      if (!interesting) continue;
      if (seen.has(line)) continue;
      seen.add(line);
      activityLines.unshift(line);
    }

    // Live-only status: in-progress phrases / active tools — not finished tool cards.
    function isLiveStatusLine(line) {
      if (!line || line.length > 160) return false;
      if (/^Explored\\s+\\d+/i.test(line)) return false;
      if (line.startsWith('>_')) return false;
      if (/^\\d+\\s+(file|search|files|searches)/i.test(line)) return false;
      if (/^(Planning next moves|Thinking|Exploring|Confirmando|Analisando|Gerando)/i.test(line)) return true;
      // Active tool progress (ellipsis / …) — completed cards usually lack this.
      if (/^(Running|Shell|Reading|Searching|Grep|Query|Web search|Listed|Glob)\\b/i.test(line) && /(?:\\u2026|\\.\\.\\.)$/.test(line)) {
        return true;
      }
      // Finished tool cards (no progress marker) must not block turn end.
      if (/^(Grep|Shell|Query|Web search|Listed|Glob|Wrote|Edited|Reading|Searching|Running|Considered)\\b/i.test(line)) {
        return false;
      }
      return false;
    }

    const recent = lines.slice(-50);
    // Prefer text status over broad DOM class guesses (aria-busy/spinner can linger globally).
    const liveWorking = recent.some(isLiveStatusLine);

    return {
      humanCount: humans.length,
      assistantTexts: assistants.map((el) => domToMarkdown(el)),
      lastHuman: humans.length ? (humans[humans.length - 1].innerText || '').trim() : '',
      generating,
      agentRunning,
      shellRunning,
      activityLines,
      liveWorking,
      pendingDecision: (function () { try { return collectPendingDecision(); } catch (e) { return null; } })(),
    };
  })()`,
  );
}

export type TurnBlock = { key: string; kind: string; text: string };

type DomDiffer = { feed: (blocks: TurnBlock[]) => void };

/**
 * Diffs turn DOM blocks by key (kind + first line + occurrence) and emits
 * only new/changed text. Assistant bubbles are skipped here because their
 * text already streams through onText; tool/shell/thinking cards are what
 * the plain chat snapshot used to drop.
 */
export function createDomDiffer(emit: (kind: string, text: string) => void): DomDiffer {
  const prev = new Map<string, string>();
  return {
    feed(blocks: TurnBlock[]): void {
      for (const block of blocks) {
        if (block.kind === "assistant") continue;
        const before = prev.get(block.key);
        if (before === undefined) {
          emit(`dom:${block.kind}`, block.text);
        } else if (block.text !== before) {
          if (block.text.startsWith(before)) {
            const delta = block.text.slice(before.length);
            if (delta) emit(`dom:${block.kind}`, delta);
          } else {
            emit(`dom:${block.kind}-update`, block.text);
          }
        }
        prev.set(block.key, block.text);
      }
    },
  };
}

/** Forward a console chunk to the recorder (via server handler) or straight to it. */
function emitConsole(
  handlers: StreamHandlers,
  recorder: ConsoleRecorderLike | undefined,
  kind: string,
  text: string,
): void {
  if (!text) return;
  if (handlers.onConsoleChunk) {
    handlers.onConsoleChunk({ kind, text });
  } else {
    recorder?.append(kind, text);
  }
}

function emitConsoleGap(
  handlers: StreamHandlers,
  recorder: ConsoleRecorderLike | undefined,
  start: number,
  end: number,
  kind: string,
): void {
  if (handlers.onConsoleGap) {
    handlers.onConsoleGap(start, end, kind);
  } else {
    recorder?.noteGap?.(start, end, kind);
  }
}

function pollTerminalsInto(
  handlers: StreamHandlers,
  recorder: ConsoleRecorderLike | undefined,
): void {
  if (!recorder?.pollTerminals) return;
  for (const chunk of recorder.pollTerminals()) {
    emitConsole(handlers, recorder, chunk.kind, chunk.text);
  }
}

/**
 * Full blocks of the current turn (everything after the last human message):
 * assistant text, tool/shell cards (with visible output), thinking, diffs.
 * Read-only: never clicks toggles — clicking an [aria-expanded="false"] element
 * inside a shell card opens the Auto-Run menu. Full shell output arrives via
 * the terminal tail and the transcript instead.
 */
export async function snapshotTurnDom(client: CdpClient): Promise<TurnBlock[]> {
  const blocks = await client.evaluate<TurnBlock[]>(
    `(() => {
    ${DOM_MARKDOWN_JS}
    const humans = [...document.querySelectorAll('[data-message-role="human"]')];
    const lastHuman = humans.length ? humans[humans.length - 1] : null;

    function kindOf(el) {
      const cls = typeof el.className === 'string' ? el.className : ((el.className && el.className.baseVal) || '');
      const dataKind = el.getAttribute('data-message-kind') || '';
      if (el.getAttribute('data-message-role') === 'ai') return 'assistant';
      if (dataKind === 'thinking' || cls.includes('thinking')) return 'thinking';
      if (cls.includes('ui-shell-tool-call')) return 'shell';
      if (cls.includes('tool-call')) return 'tool';
      return 'block';
    }

    const selector = '[data-message-role="ai"], [data-message-kind="thinking"], [class*="ui-shell-tool-call"], [class*="tool-call"]';
    const all = [...document.querySelectorAll(selector)];
    const kept = all.filter((el) => {
      if (lastHuman) {
        if (el === lastHuman || lastHuman.contains(el)) return false;
        const pos = el.compareDocumentPosition(lastHuman);
        if (!(pos & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      }
      return !all.some((other) => other !== el && other.contains(el));
    });

    const seenFirst = new Map();
    const blocks = [];
    for (const el of kept) {
      const kind = kindOf(el);
      const text = kind === "assistant" ? domToMarkdown(el) : (el.innerText || "").trim();
      if (!text) continue;
      const first = text.split('\\n')[0].slice(0, 100);
      const sig = kind + '|' + first;
      const occ = seenFirst.get(sig) || 0;
      seenFirst.set(sig, occ + 1);
      blocks.push({ key: sig + '#' + occ, kind, text: text.slice(0, 100000) });
    }
    return blocks;
  })()`,
  );
  return Array.isArray(blocks) ? blocks : [];
}

function emitActivity(
  handlers: StreamHandlers,
  snap: ChatSnapshot,
  prevKey: { value: string },
): void {
  if (!handlers.onActivity) return;
  const lines = [...snap.activityLines];
  if (snap.pendingDecision) {
    lines.unshift("Waiting for team decision…");
  } else if (snap.generating && !lines.some((l) => /gerando|generating|stop/i.test(l))) {
    lines.unshift("Generating…");
  } else if (snap.liveWorking && lines.length === 0) {
    lines.unshift("Working…");
  }
  const key = activityKey(lines);
  if (key === prevKey.value) return;
  prevKey.value = key;
  handlers.onActivity(lines);
}

function emitDecision(
  handlers: StreamHandlers,
  snap: ChatSnapshot,
  prevKey: { value: string },
): void {
  const key = decisionKey(snap.pendingDecision);
  if (key === prevKey.value) return;
  const appeared = Boolean(key) && !prevKey.value;
  prevKey.value = key;
  if (snap.pendingDecision) {
    console.log(`[cdp] decision=${JSON.stringify(snap.pendingDecision)}`);
    handlers.onDecision?.(snap.pendingDecision);
    if (appeared) {
      handlers.onStatus("cdp-waiting-decision");
    }
  } else {
    handlers.onDecision?.(null);
  }
}

async function clickDecisionOnClient(
  client: CdpClient,
  optionId: string,
): Promise<ClickDecisionResult> {
  const result = await client.evaluate<ClickDecisionResult>(
    "(() => {\n" +
      DECISION_HELPERS_JS +
      "\nreturn clickPendingOption(" +
      JSON.stringify(optionId) +
      ");\n})()",
  );
  if (!result) return { ok: false, error: "no-card" };
  return result;
}

export async function clickDecision(
  optionId: string,
  needle = config.cursorCdpTarget,
): Promise<ClickDecisionResult> {
  const id = optionId.trim();
  if (!id) return { ok: false, error: "unknown-option" };
  const slot = turnSlot(needle);

  if (slot.active) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (slot.waiter?.optionId === id) slot.waiter = null;
        resolve({ ok: false, error: "click-timeout" });
      }, 20_000);
      slot.waiter = {
        optionId: id,
        resolve: (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        },
      };
    });
  }

  const { client } = await connectToWorkbench(needle);
  try {
    return await clickDecisionOnClient(client, id);
  } finally {
    client.disconnect();
  }
}

async function flushClickWaiter(client: CdpClient, needle: string): Promise<void> {
  const slot = turnSlot(needle);
  if (!slot.waiter) return;
  const req = slot.waiter;
  slot.waiter = null;
  try {
    const result = await clickDecisionOnClient(client, req.optionId);
    console.log(`[cdp] clickDecision option=${req.optionId} ok=${result.ok} ${result.error || result.label || ""}`);
    req.resolve(result);
  } catch (err) {
    req.resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

async function focusChatInput(client: CdpClient): Promise<string> {
  const result = await client.evaluate<{ ok: boolean; info?: string; error?: string }>(`(() => {
    const strategies = ${JSON.stringify(CHAT_INPUT_SELECTORS)};
    let input = null;
    let matched = '';
    for (const sel of strategies) {
      try {
        input = document.querySelector(sel);
        if (input) { matched = sel; break; }
      } catch {}
    }
    if (!input) return { ok: false, error: 'Chat input not found. Open an Agent chat in Cursor.' };
    input.scrollIntoView({ block: 'center', behavior: 'instant' });
    input.focus();
    input.click();
    return { ok: true, info: input.tagName + ' | ' + matched };
  })()`);

  if (!result?.ok) throw new Error(result?.error || "Failed to focus the Cursor input");
  return result.info || "input";
}

async function sendPromptToComposer(client: CdpClient, text: string): Promise<void> {
  const info = await focusChatInput(client);
  console.log(`[cdp] focused ${info}`);
  await sleep(120);

  await client.pressKey("a", "KeyA", 65, 2);
  await sleep(40);
  await client.pressKey("Backspace", "Backspace", 8);
  await sleep(40);

  await client.typeText(text);
  await sleep(150);
  await client.pressKey("Enter", "Enter", 13);
  await sleep(250);

  const stillThere = await client.evaluate<boolean>(`(() => {
    const strategies = ${JSON.stringify(CHAT_INPUT_SELECTORS)};
    const typed = ${JSON.stringify(text.trim())};
    let input = null;
    for (const sel of strategies) {
      try { input = document.querySelector(sel); if (input) break; } catch {}
    }
    if (!input || !typed) return false;
    const current = ((input.isContentEditable ? (input.innerText || input.textContent) : (input.value || '')) || '').trim();
    return current.length > 0 && current.includes(typed);
  })()`);

  if (stillThere) {
    console.log("[cdp] retry submit with Ctrl+Enter");
    await client.pressKey("Enter", "Enter", 13, 2);
  }
}

export async function checkCdpHealth(): Promise<{
  ok: boolean;
  cdpUrl: string;
  wantTarget?: string;
  browser?: string;
  targetTitle?: string;
  matchMode?: string;
  windows?: Array<{ title?: string; id: string; matched: boolean }>;
  hasChatInput?: boolean;
  error?: string;
}> {
  try {
    const versionRes = await fetch(`${config.cursorCdpUrl.replace(/\/$/, "")}/json/version`);
    if (!versionRes.ok) {
      return { ok: false, cdpUrl: config.cursorCdpUrl, wantTarget: config.cursorCdpTarget, error: `HTTP ${versionRes.status} em /json/version` };
    }
    const version = (await versionRes.json()) as { Browser?: string };
    // Geral is hidden: the debug port is enough. Do not require the CURSOR_CWD window.
    if (config.geralDisabled) {
      return {
        ok: true,
        cdpUrl: config.cursorCdpUrl,
        wantTarget: config.cursorCdpTarget,
        browser: version.Browser,
        matchMode: "geral-disabled",
      };
    }
    const { client, target, windows, matchMode } = await connectToWorkbench();
    try {
      const hasChatInput = await client.evaluate<boolean>(`(() => {
        const strategies = ${JSON.stringify(CHAT_INPUT_SELECTORS)};
        for (const sel of strategies) {
          try { if (document.querySelector(sel)) return true; } catch {}
        }
        return false;
      })()`);
      return {
        ok: true,
        cdpUrl: config.cursorCdpUrl,
        wantTarget: config.cursorCdpTarget,
        browser: version.Browser,
        targetTitle: target.title,
        matchMode,
        windows,
        hasChatInput,
      };
    } finally {
      client.disconnect();
    }
  } catch (err) {
    let windows: Array<{ title?: string; id: string; matched: boolean }> | undefined;
    try {
      const targets = await listTargets(config.cursorCdpUrl);
      windows = listWorkbenchPages(targets).map((t) => ({
        title: t.title,
        id: t.id,
        matched: titleHasFolder(t.title, config.cursorCdpTarget),
      }));
    } catch {
      // ignore
    }
    return {
      ok: false,
      cdpUrl: config.cursorCdpUrl,
      wantTarget: config.cursorCdpTarget,
      windows,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runCdpChatTurn(opts: {
  text: string;
  target?: string;
  handlers: StreamHandlers;
  reopenWindow?: () => Promise<void>;
}): Promise<{ agentId: string; runId: string; status: string; endReason: string }> {
  const prompt = opts.text.trim();
  if (!prompt) throw new Error("Send text for CDP mode (CDP attachments are not supported yet).");

  const needle = opts.target || config.cursorCdpTarget;
  const slot = turnSlot(needle);
  let active = await connectToWorkbench(needle);
  opts.handlers.onStatus(`cdp=${active.target.title || active.target.id} (want=${needle})`);
  slot.active = true;
  slot.releaseRequested = false;
  let stalledSince: number | null = null;
  let stallCount = 0;
  let lastReopenAt = 0;

  try {
    const before = await snapshotChat(active.client);
    const sendDeadline = Date.now() + 20_000;
    for (;;) {
      try {
        await sendPromptToComposer(active.client, prompt);
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/Chat input not found/i.test(message) || Date.now() >= sendDeadline) throw err;
        await sleep(1000);
      }
    }

    const waitStart = Date.now();
    while (Date.now() - waitStart < 8_000) {
      const snap = await snapshotChat(active.client);
      if (snap.humanCount > before.humanCount || snap.generating || snap.lastHuman.includes(prompt.slice(0, 40))) {
        break;
      }
      await sleep(200);
    }

    let lastAssistant = "";
    let stableTicks = 0;
    let sawGenerating = false;
    let sawLiveWorking = false;
    let sawActivityHist = false;
    let idleSince: number | null = null;
    let activitySig = "";
    let lastDiagAt = 0;
    let stillWorkingAtEnd = false;
    let lastDecisionKey = "";
    let lastChangeAt = Date.now();
    let lastAgentRunning = false;
    let lastShellRunning = false;
    const activityPrev = { value: "" };
    const decisionPrev = { value: "" };
    const turnStart = Date.now();
    const hardCap = turnStart + config.cdpMaxTimeoutMs;
    let deadline = Math.min(turnStart + config.cdpTimeoutMs, hardCap);
    const baselineAssistants = before.assistantTexts.length;
    let endReason = "timeout";
    const recorder = opts.handlers.consoleRecorder;
    const domDiffer = createDomDiffer((kind, text) =>
      emitConsole(opts.handlers, recorder, kind, text),
    );

    while (Date.now() < deadline) {
      let snap: ChatSnapshot;
      try {
        await flushClickWaiter(active.client, needle);
        snap = await snapshotChat(active.client);
        if (stalledSince !== null) {
          emitConsoleGap(opts.handlers, recorder, stalledSince, Date.now(), "cdp-stall");
        }
        stalledSince = null;
        stallCount = 0;
      } catch (err) {
        if (!(err instanceof CdpTimeoutError) && !(err instanceof CdpClosedError)) throw err;
        if (stalledSince === null) stalledSince = Date.now();
        stallCount += 1;
        console.log(
          `[cdp] snapshot stall n=${stallCount} ${err instanceof Error ? err.message : err}`,
        );
        if (Date.now() - stalledSince >= config.cdpStallMaxMs) {
          endReason = "stall";
          break;
        }
        if (err instanceof CdpClosedError && Date.now() - lastReopenAt > 5_000) {
          lastReopenAt = Date.now();
          active.client.disconnect();
          if (opts.reopenWindow) {
            try {
              await opts.reopenWindow();
            } catch (reopenErr) {
              console.warn(
                "[cdp] reopen",
                reopenErr instanceof Error ? reopenErr.message : reopenErr,
              );
            }
          }
          try {
            active = await connectToWorkbench(needle);
            opts.handlers.onStatus(`cdp=${active.target.title || active.target.id} (want=${needle})`);
          } catch (connectErr) {
            console.warn(
              "[cdp] reconnect",
              connectErr instanceof Error ? connectErr.message : connectErr,
            );
          }
        }
        await sleep(config.cdpPollMs);
        continue;
      }
      if (snap.generating) sawGenerating = true;
      if (snap.liveWorking) sawLiveWorking = true;
      if (snap.activityLines.length > 0) sawActivityHist = true;
      lastAgentRunning = Boolean(snap.agentRunning);
      lastShellRunning = Boolean(snap.shellRunning);

      if (slot.releaseRequested) {
        endReason = "released";
        break;
      }

      emitDecision(opts.handlers, snap, decisionPrev);
      if (decisionPrev.value !== lastDecisionKey) {
        lastDecisionKey = decisionPrev.value;
        lastChangeAt = Date.now();
      }
      emitActivity(opts.handlers, snap, activityPrev);

      // Full console capture: terminal files + expanded tool/shell DOM cards.
      pollTerminalsInto(opts.handlers, recorder);
      try {
        domDiffer.feed(await snapshotTurnDom(active.client));
      } catch (err) {
        console.warn(
          "[cdp] turn DOM snapshot failed",
          err instanceof Error ? err.message : err,
        );
      }

      const assistants = snap.assistantTexts;
      const candidate =
        assistants.length > baselineAssistants
          ? assistants[assistants.length - 1]
          : assistants.length
            ? assistants[assistants.length - 1]
            : "";

      // Do NOT use historical activityLines here — finished Grep/Shell cards linger in the DOM.
      const stillWorking = snap.generating || snap.liveWorking || Boolean(snap.pendingDecision);
      stillWorkingAtEnd = stillWorking;

      // Soft-extend while the agent is active; never past the absolute hard cap —
      // except a pending Allow/poll waits for a human, so keep the loop alive.
      if (snap.pendingDecision) {
        deadline = Date.now() + config.cdpTimeoutMs;
      } else if (stillWorking) {
        deadline = Math.min(Date.now() + config.cdpTimeoutMs, hardCap);
      }

      if (Date.now() - lastDiagAt > 5_000) {
        lastDiagAt = Date.now();
        console.log(
          `[cdp] stillWorking agent=${snap.agentRunning} shell=${snap.shellRunning} live=${snap.liveWorking} decision=${snap.pendingDecision?.kind || "-"} activityHist=${snap.activityLines.length} len=${lastAssistant.length} stable=${stableTicks} elapsed=${Date.now() - turnStart}ms deadlineLeft=${Math.max(0, deadline - Date.now())}ms`,
        );
      }

      const nextActivitySig = activitySignature(snap.activityLines);
      const activityAdvanced = nextActivitySig !== "" && nextActivitySig !== activitySig;
      if (nextActivitySig !== "") activitySig = nextActivitySig;

      if (candidate && candidate !== lastAssistant) {
        if (candidate.startsWith(lastAssistant)) {
          const delta = candidate.slice(lastAssistant.length);
          if (delta) opts.handlers.onText(delta);
        } else if (!lastAssistant) {
          opts.handlers.onText(candidate);
        } else if (opts.handlers.onReplace) {
          opts.handlers.onStatus("cdp-assistant-replace");
          opts.handlers.onReplace(candidate);
        } else {
          opts.handlers.onStatus("cdp-dom-refresh");
          opts.handlers.onText(`\n${candidate}`);
        }
        lastAssistant = candidate;
        lastChangeAt = Date.now();
        stableTicks = 0;
        idleSince = null;
      } else if (stillWorking || activityAdvanced) {
        if (activityAdvanced) lastChangeAt = Date.now();
        stableTicks = 0;
        idleSince = null;
      } else {
        stableTicks += 1;
      }

      if (
        snap.agentRunning &&
        snap.shellRunning &&
        !snap.pendingDecision &&
        lastAssistant.trim().length > 0 &&
        Date.now() - lastChangeAt >= config.cdpShellStaleMs
      ) {
        endReason = "shell-background";
        break;
      }

      if (stillWorking) {
        await sleep(config.cdpPollMs);
        continue;
      }

      const graceMs = config.cdpIdleGraceMs;
      const readyToGrace =
        lastAssistant.length > 0 &&
        stableTicks >= STABLE_TICKS_REQUIRED &&
        (sawGenerating || sawLiveWorking || sawActivityHist);

      if (readyToGrace) {
        if (idleSince === null) {
          idleSince = Date.now();
          console.log(
            `[cdp] idle candidate len=${lastAssistant.length} starting grace ${graceMs}ms`,
          );
          opts.handlers.onActivity?.(["Aguardando resposta final…"]);
        } else if (Date.now() - idleSince >= graceMs) {
          endReason = "stable+grace";
          break;
        }
      }

      await sleep(config.cdpPollMs);
    }

    let status: string;
    if (endReason === "stall") {
      status = "timeout";
      opts.handlers.onStatus("Cursor travado ou reiniciando");
      opts.handlers.onActivity?.(["Cursor travado ou reiniciando"]);
    } else if (endReason === "stable+grace") {
      status = "finished";
    } else if (endReason === "shell-background") {
      opts.handlers.onStatus("Comando ainda rodando no Cursor; console liberado");
      status = lastAssistant ? "finished" : "empty";
    } else if (endReason === "released") {
      opts.handlers.onStatus("Console liberado pelo painel");
      status = lastAssistant ? "finished" : "empty";
    } else if (!lastAssistant) {
      opts.handlers.onStatus("sem texto assistente detectado (talvez ainda gerando no IDE)");
      endReason = "empty";
      status = "empty";
    } else {
      status = "timeout";
      opts.handlers.onStatus(
        "timeout: bridge parou de observar; Cursor pode ainda estar rodando",
      );
      opts.handlers.onActivity?.([
        "Timeout — resposta parcial; Cursor pode ainda estar rodando",
      ]);
    }

    console.log(
      `[cdp] turn end reason=${endReason} status=${status} len=${lastAssistant.length} elapsed=${Date.now() - turnStart}ms stillWorkingAtEnd=${stillWorkingAtEnd} agent=${lastAgentRunning} shell=${lastShellRunning} sawGenerating=${sawGenerating} sawLive=${sawLiveWorking} sawActivityHist=${sawActivityHist}`,
    );
    if (status !== "timeout") {
      opts.handlers.onActivity?.([]);
    }

    // Last chance inside the turn: terminals + transcript for the bundle.
    pollTerminalsInto(opts.handlers, recorder);
    try {
      domDiffer.feed(await snapshotTurnDom(active.client));
    } catch {
      // best-effort final capture
    }
    recorder?.captureTranscript?.();

    return {
      agentId: `cdp:${active.target.id}`,
      runId: `cdp-${Date.now()}`,
      status,
      endReason,
    };
  } finally {
    if (slot.waiter) {
      slot.waiter.resolve({ ok: false, error: "turn-ended" });
      slot.waiter = null;
    }
    slot.active = false;
    slot.releaseRequested = false;
    active.client.disconnect();
  }
}

/**
 * Post-turn background tail: the room console was released (shell still
 * running, manual release, timeout, stall) but Cursor may keep producing
 * output. Keep reading (own read-only CDP connection, no turn slot) until
 * Cursor is idle for consoleTailIdleMs or the tail cap hits.
 */
export async function tailConsoleAfterTurn(opts: {
  target?: string;
  handlers: StreamHandlers;
  reopenWindow?: () => Promise<void>;
  /** Called (throttled) while Cursor is still working after the release. */
  onWorking?: () => void;
  /** Reply text already shown when the tail started (growth baseline). */
  initialAssistantText?: string;
  /** Full reply text changed after the release; carries the whole text. */
  onAssistantText?: (fullText: string) => void;
}): Promise<{ tailComplete: boolean; reason: string; assistantText: string }> {
  const needle = opts.target || config.cursorCdpTarget;
  const recorder = opts.handlers.consoleRecorder;
  const domDiffer = createDomDiffer((kind, text) =>
    emitConsole(opts.handlers, recorder, kind, text),
  );
  const deadline = Date.now() + config.consoleTailMaxMs;
  let active: Awaited<ReturnType<typeof connectToWorkbench>> | null = null;
  let idleSince: number | null = null;
  let lastWorkingNotifyAt = 0;
  let gapStart: number | null = null;
  let connectedOnce = false;
  let lastTranscriptAt = 0;
  let lastReopenAt = 0;
  let initialHumanCount: number | null = null;
  let reportedAssistantText = (opts.initialAssistantText || "").trim();

  try {
    while (Date.now() < deadline) {
      if (!active) {
        try {
          active = await connectToWorkbench(needle);
          connectedOnce = true;
        } catch {
          if (opts.reopenWindow && Date.now() - lastReopenAt > 5_000) {
            lastReopenAt = Date.now();
            try {
              await opts.reopenWindow();
            } catch {
              // ignore; keep retrying until the deadline
            }
          }
          await sleep(1_000);
          continue;
        }
      }

      let snap: ChatSnapshot;
      try {
        snap = await snapshotChat(active.client);
        if (gapStart !== null) {
          emitConsoleGap(opts.handlers, recorder, gapStart, Date.now(), "cdp-tail-stall");
          gapStart = null;
        }
      } catch {
        if (gapStart === null) gapStart = Date.now();
        active.client.disconnect();
        active = null;
        await sleep(config.cdpPollMs);
        continue;
      }

      pollTerminalsInto(opts.handlers, recorder);
      try {
        domDiffer.feed(await snapshotTurnDom(active.client));
      } catch {
        // best-effort; terminal tail + transcript still cover the output
      }

      // Reply text written after the release: track the latest assistant
      // bubble, and stop if a new human message superseded this turn.
      if (initialHumanCount === null) {
        initialHumanCount = snap.humanCount;
      } else if (snap.humanCount > initialHumanCount) {
        return {
          tailComplete: false,
          reason: "new-message",
          assistantText: reportedAssistantText,
        };
      }
      const candidate =
        snap.assistantTexts[snap.assistantTexts.length - 1]?.trim() || "";
      if (candidate && candidate !== reportedAssistantText) {
        reportedAssistantText = candidate;
        opts.onAssistantText?.(candidate);
      }
      if (Date.now() - lastTranscriptAt > 15_000) {
        lastTranscriptAt = Date.now();
        recorder?.captureTranscript?.();
      }

      const stillWorking = snap.agentRunning || snap.shellRunning || snap.liveWorking;
      if (!stillWorking) {
        if (idleSince === null) idleSince = Date.now();
        if (Date.now() - idleSince >= config.consoleTailIdleMs) {
          return {
            tailComplete: connectedOnce,
            reason: "idle",
            assistantText: reportedAssistantText,
          };
        }
      } else {
        idleSince = null;
        if (Date.now() - lastWorkingNotifyAt >= 30_000) {
          lastWorkingNotifyAt = Date.now();
          opts.onWorking?.();
        }
      }
      await sleep(Math.max(400, config.cdpPollMs));
    }
    return {
      tailComplete: false,
      reason: connectedOnce ? "tail-max" : "no-window",
      assistantText: reportedAssistantText,
    };
  } finally {
    active?.client.disconnect();
    recorder?.captureTranscript?.();
  }
}

export async function cursorWindowOpen(needle: string): Promise<boolean> {
  const targets = await listTargets(config.cursorCdpUrl);
  return listWorkbenchPages(targets).some((target) => titleHasFolder(target.title, needle));
}

export type CursorWindowState = {
  state: "busy" | "idle" | "unknown";
  reason: string;
};

/**
 * Read-only look at a Cursor window before the idle closer may shut it:
 * is the agent, a shell command, a live status line, or a pending team
 * decision still active inside Cursor itself? Any read failure is
 * "unknown" so the caller errs on the side of keeping the window open.
 */
export async function inspectCursorWindow(needle: string): Promise<CursorWindowState> {
  let active: Awaited<ReturnType<typeof connectToWorkbench>> | null = null;
  try {
    active = await connectToWorkbench(needle);
    const snap = await snapshotChat(active.client);
    if (snap.pendingDecision) return { state: "busy", reason: "decision" };
    if (snap.agentRunning) return { state: "busy", reason: "agent-running" };
    if (snap.shellRunning) return { state: "busy", reason: "shell-running" };
    if (snap.liveWorking) return { state: "busy", reason: "live-working" };
    return { state: "idle", reason: "idle" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { state: "unknown", reason: `cdp:${message.slice(0, 80)}` };
  } finally {
    active?.client.disconnect();
  }
}

export async function closeCursorWindow(needle: string): Promise<void> {
  const targets = await listTargets(config.cursorCdpUrl);
  const page = listWorkbenchPages(targets).find((target) => titleHasFolder(target.title, needle));
  if (!page) return;
  const version = (await fetch(`${config.cursorCdpUrl}/json/version`).then((res) => res.json())) as {
    webSocketDebuggerUrl?: string;
  };
  if (!version.webSocketDebuggerUrl) return;
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(version.webSocketDebuggerUrl!);
    const timer = setTimeout(() => {
      ws.close();
      resolve();
    }, 5000);
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({ id: 1, method: "Target.closeTarget", params: { targetId: page.id } }),
      );
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number };
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function openCursorFolder(folder: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  const child = spawn(config.cursorBin, ["--user-data-dir", config.cursorUserDataDir, folder], {
    env: {
      ...process.env,
      DISPLAY: config.cursorDisplay,
      XDG_RUNTIME_DIR: config.cursorRuntimeDir,
      HOME: process.env.HOME || "/home/bridge",
    },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}
