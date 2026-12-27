import { createRoomRtc } from "./rtc.js";
import { t, applyI18n } from "./i18n.js?v=9";
import { renderMarkdownSafe } from "./markdown.js";

applyI18n();

const messagesEl = document.getElementById("messages");
const form = document.getElementById("composer");
const textEl = document.getElementById("text");
const filesEl = document.getElementById("files");
const chipsEl = document.getElementById("file-chips");
const sendBtn = document.getElementById("send");
const logoutBtn = document.getElementById("logout");
const clearHistoryBtn = document.getElementById("clear-history");
const clearHistoryDialog = document.getElementById("clear-history-dialog");
const clearHistoryCancel = document.getElementById("clear-history-cancel");
const clearHistoryConfirm = document.getElementById("clear-history-confirm");
const clearHistoryError = document.getElementById("clear-history-error");
const deleteMessageDialog = document.getElementById("delete-message-dialog");
const deleteMessageCancel = document.getElementById("delete-message-cancel");
const deleteMessageConfirm = document.getElementById("delete-message-confirm");
const deleteMessageError = document.getElementById("delete-message-error");
const stopTurnDialog = document.getElementById("stop-turn-dialog");
const stopTurnCancel = document.getElementById("stop-turn-cancel");
const stopTurnConfirm = document.getElementById("stop-turn-confirm");
const stopTurnError = document.getElementById("stop-turn-error");
const newConversationBtn = document.getElementById("new-conversation");
const newConversationDialog = document.getElementById("new-conversation-dialog");
const newConversationCancel = document.getElementById("new-conversation-cancel");
const newConversationConfirm = document.getElementById("new-conversation-confirm");
const newConversationError = document.getElementById("new-conversation-error");
const meLabel = document.getElementById("me-label");
const presenceLabel = document.getElementById("presence-label");
const busyLabel = document.getElementById("busy-label");
const typingLabel = document.getElementById("typing-label");
const activityPanel = document.getElementById("agent-activity");
const activityBody = document.getElementById("agent-activity-body");
const turnClock = document.getElementById("turn-clock");
const consolePanel = document.getElementById("console-panel");
const consoleBody = document.getElementById("console-body");
const consoleAnswerOpen = document.getElementById("console-answer-open");
const consoleAnswerDialog = document.getElementById("console-answer-dialog");
const consoleAnswerBody = document.getElementById("console-answer-body");
const consoleAnswerClose = document.getElementById("console-answer-close");
const consoleAnswerCopy = document.getElementById("console-answer-copy");
const consoleToggle = document.getElementById("console-toggle");
const consoleBadge = document.getElementById("console-badge");
const consoleDlLog = document.getElementById("console-download-log");
const consoleDlDetail = document.getElementById("console-download-detail");
const decisionCard = document.getElementById("decision-card");
const decisionTitle = document.getElementById("decision-title");
const decisionPrompt = document.getElementById("decision-prompt");
const decisionOptions = document.getElementById("decision-options");
const decisionStatus = document.getElementById("decision-status");
const historyLoader = document.getElementById("history-loader");
const livePanel = document.querySelector(".live-panel");
const liveJoinBtn = document.getElementById("live-join");
const liveLeaveBtn = document.getElementById("live-leave");
const liveMicBtn = document.getElementById("live-mic");
const liveCamBtn = document.getElementById("live-cam");
const liveTiles = document.getElementById("live-tiles");
const liveStatus = document.getElementById("live-status");
const liveRoster = document.getElementById("live-roster");
const roomTabs = document.getElementById("room-tabs");
const adminOpenBtn = document.getElementById("admin-open");
const adminDialog = document.getElementById("admin-dialog");

/** @type {File[]} */
let pendingFiles = [];
/** @type {string | null} */
let myClientId = null;
/** @type {string | null} */
let myDisplayName = null;
let myRole = "member";
let currentRoom = localStorage.getItem("bridgeRoom") || "geral";
let liveRoom = "geral";
let canPublish = false;
/** "sdk" | "cdp" from /api/me: SDK gets "Parar" + confirm, CDP keeps "Liberar". */
let bridgeBackend = "";
const publishBtn = document.getElementById("publish");
const releaseBtn = document.getElementById("release");
/** @type {{ id: string, title: string, status: string, statusError?: string, busy?: boolean, busyBy?: { displayName?: string } | null, removable?: boolean, sharedDeps?: boolean }[]} */
let rooms = [];
/** @type {EventSource | null} */
let roomEvents = null;
/** @type {EventSource | null} */
let statusEvents = null;
let roomBusy = false;
let cursorWorking = false;
let busyByCurrent = null;
/** @type {Map<string, HTMLElement>} */
const bubbleById = new Map();
/** @type {Map<string, any>} */
const messageMeta = new Map();
/** @type {Map<string, Set<string>>} */
const downloadsByMessage = new Map();
/** @type {string | null} */
let pendingDeleteId = null;

let localTyping = false;
let draftTimer = null;
let typingHideTimer = null;
let applyingRemoteDraft = false;
let pinToBottom = true;
let turnStartedAt = null;
let turnClockTimer = null;
let liveElapsedTimer = null;
/** @type {{ kind?: string, prompt?: string, options?: { id: string, label: string }[] } | null} */
let currentDecision = null;
let decisionSubmitting = false;
let decisionHideTimer = null;
let historyHasMore = false;
/** @type {string | null} */
let oldestLoadedId = null;
let loadingOlder = false;

const PIN_THRESHOLD_PX = 80;
const HISTORY_TOP_PX = 80;

function roomQuery() {
  return `room=${encodeURIComponent(currentRoom)}`;
}

function updateLiveControls() {
  const on = rtc.isInLive();
  if (livePanel) livePanel.classList.toggle("live-panel--on", on);
  liveJoinBtn.hidden = on;
  liveLeaveBtn.hidden = !on;
  liveMicBtn.disabled = !on;
  liveCamBtn.disabled = !on;
  liveMicBtn.textContent = rtc.getMicEnabled() ? t("live.micOn") : t("live.micOff");
  liveCamBtn.textContent = rtc.getCamEnabled() ? t("live.camOn") : t("live.camOff");
}

function syncLivePanel() {
  if (livePanel) livePanel.hidden = currentRoom !== liveRoom;
}

function firstReadyRoom(list) {
  const ready = list.find((room) => room.status === "ready");
  return (ready || list[0] || {}).id || liveRoom;
}

function updateLiveRoster(peers, inLive) {
  const others = (peers || []).filter((p) => p.clientId !== myClientId);
  if (!others.length) {
    liveRoster.textContent = inLive ? t("live.onlyYou") : t("live.nobody");
    return;
  }
  liveRoster.textContent = t("live.with", {
    names: others.map((p) => p.displayName).join(", "),
  });
}

const rtc = createRoomRtc({
  getClientId: () => myClientId,
  getDisplayName: () => myDisplayName,
  tilesEl: liveTiles,
  statusEl: liveStatus,
  onPeersChanged: (peers, inLive) => {
    updateLiveRoster(peers, inLive);
    updateLiveControls();
  },
});

liveJoinBtn.addEventListener("click", async () => {
  try {
    liveJoinBtn.disabled = true;
    await rtc.join();
  } catch (err) {
    appendSystem(err instanceof Error ? err.message : t("live.joinFailed"));
    liveStatus.textContent = t("live.failed");
  } finally {
    liveJoinBtn.disabled = false;
    updateLiveControls();
  }
});

liveLeaveBtn.addEventListener("click", async () => {
  await rtc.leave();
  updateLiveControls();
});

liveMicBtn.addEventListener("click", () => {
  rtc.setMicEnabled(!rtc.getMicEnabled());
  updateLiveControls();
});

liveCamBtn.addEventListener("click", () => {
  rtc.setCamEnabled(!rtc.getCamEnabled());
  updateLiveControls();
});

function formatTime(ts) {
  if (!ts || !Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function basenamePath(p) {
  const parts = String(p || "").split("/").filter(Boolean);
  return parts[parts.length - 1] || p;
}

function isPinnedToBottom() {
  const el = messagesEl;
  return el.scrollHeight - el.scrollTop - el.clientHeight < PIN_THRESHOLD_PX;
}

function scrollToBottom(force = false) {
  if (force || pinToBottom) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
    pinToBottom = true;
  }
}

function scrollToBottomIfPinned() {
  if (pinToBottom || isPinnedToBottom()) {
    pinToBottom = true;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

function firstHistoryId(messages) {
  for (const msg of messages || []) {
    if (msg?.id && msg.role !== "system") return msg.id;
  }
  return messages?.[0]?.id || null;
}

function syncHistoryLoader() {
  if (!historyLoader) return;
  if (historyLoader.parentNode !== messagesEl) {
    messagesEl.insertBefore(historyLoader, messagesEl.firstChild);
  }
  if (loadingOlder) {
    historyLoader.hidden = false;
    historyLoader.textContent = t("history.loading");
  } else if (historyHasMore) {
    historyLoader.hidden = false;
    historyLoader.textContent = t("history.olderHint");
  } else {
    historyLoader.hidden = true;
    historyLoader.textContent = "";
  }
}

async function loadOlderHistory() {
  if (!historyHasMore || loadingOlder || !oldestLoadedId) return;
  loadingOlder = true;
  syncHistoryLoader();
  const prevHeight = messagesEl.scrollHeight;
  const prevTop = messagesEl.scrollTop;
  try {
    const res = await fetch(
      `/api/history?before=${encodeURIComponent(oldestLoadedId)}&limit=40&${roomQuery()}`,
    );
    if (res.status === 401) {
      location.href = "/";
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t("history.loading"));
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    if (msgs.length === 0) {
      historyHasMore = false;
    } else {
      historyHasMore = Boolean(data.hasMore);
      oldestLoadedId = firstHistoryId(msgs) || oldestLoadedId;
    }
    const fragment = document.createDocumentFragment();
    for (const msg of msgs) {
      if (msg.role === "system") {
        const el = document.createElement("div");
        el.className = "bubble system";
        el.textContent = msg.text;
        fragment.appendChild(el);
      } else {
        ensureBubble(msg, { parent: fragment, skipScroll: true });
      }
    }
    const anchor = historyLoader?.nextSibling || messagesEl.firstChild;
    messagesEl.insertBefore(fragment, anchor);
  } catch (err) {
    console.warn("[ui] older history", err);
  } finally {
    const delta = messagesEl.scrollHeight - prevHeight;
    messagesEl.scrollTop = prevTop + delta;
    loadingOlder = false;
    syncHistoryLoader();
    if (historyHasMore && messagesEl.scrollHeight <= messagesEl.clientHeight + 8) {
      void loadOlderHistory();
    }
  }
}

messagesEl.addEventListener("scroll", () => {
  pinToBottom = isPinnedToBottom();
  if (!pinToBottom && messagesEl.scrollTop < HISTORY_TOP_PX) {
    void loadOlderHistory();
  }
});

function buildMetaText(meta) {
  if (!meta) return "";
  if (meta.role === "user") {
    const name = meta.displayName || t("meta.user");
    const time = formatTime(meta.createdAt);
    return time ? `${name} · ${time}` : name;
  }
  if (meta.role === "assistant") {
    const parts = [t("meta.agent")];
    if (meta.startedBy) parts.push(t("meta.by", { name: meta.startedBy }));
    if (meta.running) {
      const start = formatTime(meta.createdAt || meta.startedAt);
      const elapsed = formatDuration(
        Date.now() - (meta.createdAt || meta.startedAt || Date.now()),
      );
      if (start) parts.push(t("meta.started", { time: start }));
      if (meta.run?.state === "reconectando") parts.push(runStateLabel(meta.run));
      else if (meta.run?.state === "finalizando") parts.push(t("meta.closing"));
      else parts.push(meta.awaitingFinal ? t("meta.awaiting") : t("meta.running"));
      if (elapsed) parts.push(elapsed);
      return parts.join(" · ");
    }
    const start = formatTime(meta.createdAt);
    const end = formatTime(meta.completedAt);
    if (start && end) parts.push(`${start} → ${end}`);
    else if (start) parts.push(start);
    if (meta.durationMs != null) parts.push(formatDuration(meta.durationMs));
    if (meta.run?.state === "interrompida" && meta.run.stoppedBy) {
      parts.push(
        t("run.stoppedBy", {
          name: meta.run.stoppedBy.name,
          time: formatTime(meta.run.stoppedBy.at),
        }),
      );
    } else if (meta.status) {
      if (meta.status === "timeout") {
        parts.push(t("meta.timeout"));
      } else {
        parts.push(meta.status);
      }
    }
    return parts.join(" · ");
  }
  return "";
}

const RUN_STATE_LABELS = {
  enviando: "Enviando ao Cursor",
  recebida: "Recebida pelo Cursor",
  em_execucao: "Em execução",
  recebendo_resposta: "Recebendo resposta",
  finalizando: "Resposta recebida, encerrando",
  reconectando: "Reconectando ao Cursor",
  concluida: "Concluída",
  falha: "Falha",
  interrompida: "Interrompida",
  aguardando_reconciliacao: "Aguardando reconciliação",
};

function formatDateTime(ts) {
  if (!ts || !Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleString(undefined, {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function reconnectSummary(run) {
  const list = Array.isArray(run?.reconnects) ? run.reconnects : [];
  const resumed = list.filter((r) => r.phase === "resumed").length;
  const sdkRetries = list.filter((r) => r.phase === "reconnecting").length;
  const lastRetry = [...list].reverse().find((r) => r.phase === "retry" || r.phase === "reconnecting");
  return { list, resumed, sdkRetries, total: resumed + sdkRetries, lastRetry };
}

function runStateLabel(run) {
  if (run.state === "interrompida" && run.stoppedBy) {
    return t("run.stoppedBy", { name: run.stoppedBy.name, time: formatTime(run.stoppedBy.at) });
  }
  const daemonMode = typeof bridgeBackend !== "undefined" && bridgeBackend === "daemon";
  const base =
    run.state === "reconectando" && daemonMode
      ? "Reconectando ao modelo"
      : RUN_STATE_LABELS[run.state] || run.state || "";
  const rc = reconnectSummary(run);
  if (run.state === "reconectando" && rc.lastRetry) {
    return rc.lastRetry.source === "resumeTurn"
      ? daemonMode
        ? `${base} (tentativa ${rc.lastRetry.attempt})`
        : `${base} (tentativa ${rc.lastRetry.attempt}/3)`
      : `${base} (SDK, tentativa ${rc.lastRetry.attempt})`;
  }
  if (run.state === "falha" && /Conexão com o (Cursor|modelo) caiu/.test(run.error || "")) {
    return "Falha (conexão)";
  }
  if (run.state === "concluida" && rc.total > 0) {
    return `${base} · ${rc.total} reconex${rc.total === 1 ? "ão" : "ões"}`;
  }
  return base;
}

function buildRunPanelText(run) {
  if (!run) return "";
  const lines = [];
  lines.push(`Execução: ${run.runId || "—"}`);
  if (run.agentId) lines.push(`Agente: ${run.agentId}`);
  if (run.model) lines.push(`Modelo: ${run.model}`);
  lines.push(`Estado: ${runStateLabel(run) || "—"}`);
  if (Array.isArray(run.runIds) && run.runIds.length > 1) {
    lines.push(`Execuções do turno: ${run.runIds.join(", ")}`);
  }
  if (Array.isArray(run.states) && run.states.length) {
    lines.push(
      `Linha do tempo: ${run.states
        .map((s) => `${RUN_STATE_LABELS[s.state] || s.state} ${formatDateTime(s.at)}`)
        .join(" → ")}`,
    );
  }
  if (run.sentAt) lines.push(`Envio: ${formatDateTime(run.sentAt)}`);
  if (run.firstTokenAt) lines.push(`Primeira resposta: ${formatDateTime(run.firstTokenAt)}`);
  if (run.lastEventAt) lines.push(`Última atualização: ${formatDateTime(run.lastEventAt)}`);
  if (run.completedAt) lines.push(`Conclusão: ${formatDateTime(run.completedAt)}`);
  if (run.sentAt && run.completedAt) {
    lines.push(`Duração total: ${formatDuration(run.completedAt - run.sentAt)}`);
  }
  const charParts = [];
  if (run.chars != null) charParts.push(`stream ${Number(run.chars).toLocaleString()}`);
  if (run.finalChars != null) charParts.push(`final ${Number(run.finalChars).toLocaleString()}`);
  if (run.diskChars != null) charParts.push(`disco ${Number(run.diskChars).toLocaleString()}`);
  if (charParts.length) lines.push(`Caracteres: ${charParts.join(" · ")}`);
  if (run.blocks != null) lines.push(`Blocos recebidos: ${run.blocks}`);
  const integrityLabel =
    run.integrity === "ok"
      ? "OK (resultado final confere com o disco)"
      : run.integrity === "mismatch"
        ? "Divergência entre o texto transmitido e o resultado final/disco"
        : run.integrity === "pending"
          ? "Pendente"
          : "Desconhecida";
  lines.push(`Integridade: ${integrityLabel}`);
  if (run.resultKind) lines.push(`Tipo de retorno: ${run.resultKind}`);
  if (run.error) lines.push(`Erro: ${run.error}`);
  {
    const rc = reconnectSummary(run);
    if (rc.list.length) {
      const phaseLabel = {
        reconnecting: "SDK reconectando",
        connected: "conexão restabelecida",
        retry: "conexão caiu, nova tentativa",
        resumed: "turno retomado",
        gave_up: "reconexão esgotada",
      };
      lines.push("Reconexões:");
      for (const r of rc.list) {
        const who = r.source === "sdk" ? "SDK" : "ponte";
        const run2 = r.runId ? ` run=${r.runId}` : "";
        const why = r.reason ? ` — ${r.reason}` : "";
        lines.push(`- ${formatDateTime(r.at)} [${who}] ${phaseLabel[r.phase] || r.phase} #${r.attempt}${run2}${why}`);
      }
    }
  }
  if (run.slim) {
    const parts = [];
    if (run.filesCount) parts.push(`${run.filesCount} arquivo(s)`);
    if (run.stepsCount) parts.push(`${run.stepsCount} etapa(s)`);
    if (parts.length) lines.push(`${parts.join(" · ")} — carregando…`);
  }
  if (Array.isArray(run.files) && run.files.length) {
    lines.push("Arquivos:");
    for (const f of run.files) {
      const size = f.size != null ? ` · ${f.size} bytes` : "";
      lines.push(`- ${f.name} (${f.action}${f.confirmed ? ", confirmado" : ", não confirmado"})${size}`);
    }
  }
  if (Array.isArray(run.steps) && run.steps.length) {
    lines.push("Etapas:");
    for (const s of run.steps) {
      const end = s.finishedAt ? formatDuration(s.finishedAt - s.startedAt) : "";
      const cmd = s.command ? ` — ${s.command.length > 160 ? `${s.command.slice(0, 160)}…` : s.command}` : "";
      const stageSuffix = Array.isArray(s.stages) && s.stages.length ? ` [${s.stages.join("+")}]` : "";
      lines.push(
        `- ${s.label}${stageSuffix}: ${s.status}${end ? ` (${end})` : ""}${s.exitCode != null ? ` exit=${s.exitCode}` : ""}${cmd}`,
      );
    }
  }
  return lines.join("\n");
}

function syncRunPanel(messageId) {
  const el = bubbleById.get(messageId);
  const run = messageMeta.get(messageId)?.run;
  if (!el || !run) return;
  let panel = el.querySelector("details.run-panel");
  if (!panel) {
    panel = document.createElement("details");
    panel.className = "run-panel";
    const summary = document.createElement("summary");
    summary.className = "run-panel-summary";
    const body = document.createElement("pre");
    body.className = "run-panel-body";
    panel.appendChild(summary);
    panel.appendChild(body);
    panel.addEventListener("toggle", () => {
      if (panel.open) void loadFullRun(messageId);
    });
    const foot = el.querySelector(".bubble-foot");
    if (foot) el.insertBefore(panel, foot);
    else el.appendChild(panel);
  }
  const summary = panel.querySelector(".run-panel-summary");
  const mark = run.integrity === "ok" ? " ✓ íntegra" : run.integrity === "mismatch" ? " ⚠ divergente" : "";
  if (summary) {
    summary.textContent = `Detalhes da execução · ${runStateLabel(run)}${mark}`;
  }
  const body = panel.querySelector(".run-panel-body");
  if (body) body.textContent = buildRunPanelText(run);
}

/** @type {Set<string>} */
const runFetches = new Set();

/** History/snapshot runs are slim; fetch files + steps when the panel opens. */
async function loadFullRun(messageId) {
  const meta = messageMeta.get(messageId);
  if (!meta?.run?.slim || runFetches.has(messageId)) return;
  runFetches.add(messageId);
  try {
    const res = await fetch(`/api/run?messageId=${encodeURIComponent(messageId)}&${roomQuery()}`);
    if (res.status === 401) {
      location.href = "/";
      return;
    }
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    const current = messageMeta.get(messageId);
    // A live run_update may have replaced the slim record meanwhile.
    if (data?.run && current?.run?.slim) {
      current.run = data.run;
      messageMeta.set(messageId, current);
      syncRunPanel(messageId);
    }
  } catch (err) {
    console.warn("[ui] run details", err);
  } finally {
    runFetches.delete(messageId);
  }
}

function updateBubbleMeta(messageId) {
  const el = bubbleById.get(messageId);
  if (!el) return;
  let metaEl = el.querySelector(".bubble-meta");
  if (!metaEl) {
    metaEl = document.createElement("div");
    metaEl.className = "bubble-meta";
    const foot = el.querySelector(".bubble-foot");
    if (foot) foot.insertBefore(metaEl, foot.firstChild);
    else el.appendChild(metaEl);
  }
  metaEl.textContent = buildMetaText(messageMeta.get(messageId));
  syncDeleteControl(messageId);
  syncCopyControl(messageId);
}

function ensureDownloadsContainer(messageId) {
  const el = bubbleById.get(messageId);
  if (!el) return null;
  let box = el.querySelector(".bubble-downloads");
  if (!box) {
    box = document.createElement("div");
    box.className = "bubble-downloads";
    const foot = el.querySelector(".bubble-foot");
    const meta = el.querySelector(".bubble-meta");
    if (foot) el.insertBefore(box, foot);
    else if (meta) el.insertBefore(box, meta);
    else el.appendChild(box);
  }
  return box;
}

function addDownloadButton(messageId, path, kind = "file") {
  if (!path) return;
  if (!downloadsByMessage.has(messageId)) downloadsByMessage.set(messageId, new Set());
  const set = downloadsByMessage.get(messageId);
  if (set.has(path)) return;
  set.add(path);

  const bubble = ensureBubble({
    id: messageId,
    role: "assistant",
    text: messageMeta.get(messageId)?.text || "",
    createdAt: messageMeta.get(messageId)?.createdAt,
  });
  const box = ensureDownloadsContainer(messageId);
  if (!box) return;

  const a = document.createElement("a");
  a.className = "artifact-dl";
  a.href = `/api/artifacts/download?path=${encodeURIComponent(path)}&${roomQuery()}`;
  a.setAttribute("download", "");
  const label = document.createElement("span");
  label.textContent =
    kind === "dir"
      ? t("dl.dir", { name: basenamePath(path) })
      : t("dl.file", { name: basenamePath(path) });
  a.appendChild(label);
  a.title = path;
  box.appendChild(a);
  scrollToBottomIfPinned();
}

/** @type {string | null} */
let consoleMessageId = null;
let consoleCapturing = false;
/** Raw markdown per message for the answer dialog (copy source). */
const consoleAnswerRawById = new Map();

function consoleDownloadHref(messageId, format) {
  return `/api/console/download?messageId=${encodeURIComponent(messageId)}&format=${format}&${roomQuery()}`;
}

/**
 * Per-bubble console links: the answer (.md, main) and the detailed log
 * (.log, secondary, smaller). Shown for running turns, finished turns with
 * a capture, and errored turns alike.
 */
function syncConsoleButtons(messageId) {
  if (!messageId || !bubbleById.has(messageId)) return;
  const meta = messageMeta.get(messageId);
  const logMeta = meta?.consoleLog;
  const show = Boolean(logMeta || meta?.running || meta?.status === "error");
  if (!show) return;
  const box = ensureDownloadsContainer(messageId);
  if (!box) return;
  const ensureLink = (format, className, labelKey) => {
    let el = box.querySelector(`a.console-dl[data-format="${format}"]`);
    if (!el) {
      el = document.createElement("a");
      el.className = className;
      el.dataset.format = format;
      el.target = "_blank";
      el.rel = "noopener";
      const label = document.createElement("span");
      label.textContent = t(labelKey);
      el.appendChild(label);
      box.appendChild(el);
    }
    el.href = consoleDownloadHref(messageId, format);
    return el;
  };
  const answerLink = ensureLink("answer", "artifact-dl console-dl", "console.downloadAnswer");
  const logLink = ensureLink(
    "log",
    "console-dl console-dl-detail",
    "console.downloadLogDetail",
  );
  // Answer first (primary), detailed log right after it (secondary).
  box.insertBefore(answerLink, logLink);
  // Drop legacy per-bubble zip links created by older builds.
  box.querySelector(`a.console-dl[data-format="zip"]`)?.remove();
  let badge = box.querySelector(".console-capturing");
  if (logMeta?.capturing && !badge) {
    badge = document.createElement("span");
    badge.className = "console-capturing";
    badge.textContent = t("console.capturing");
    box.appendChild(badge);
  } else if (badge && !logMeta?.capturing) {
    badge.remove();
  }
}

function syncConsolePanel(messageId, logMeta) {
  if (messageId) consoleMessageId = messageId;
  if (!consoleMessageId || !consolePanel) return;
  if (consoleDlLog) consoleDlLog.href = consoleDownloadHref(consoleMessageId, "answer");
  if (consoleDlDetail) consoleDlDetail.href = consoleDownloadHref(consoleMessageId, "log");
  consoleCapturing = Boolean(logMeta?.capturing);
  if (consoleBadge) {
    consoleBadge.hidden = !consoleCapturing;
    if (consoleCapturing) consoleBadge.textContent = t("console.capturing");
  }
}

function appendConsoleChunk(data) {
  const messageId = data?.messageId;
  if (!messageId || !data.text || !consolePanel || !consoleBody) return;
  if (consoleMessageId !== messageId) {
    clearConsoleText();
    consoleAnswerRawById.delete(messageId);
    if (consoleAnswerBody) {
      consoleAnswerBody.textContent = "";
      consoleAnswerBody.classList.remove("md-rendered");
    }
    syncConsolePanel(messageId, { capturing: true });
  }
  consolePanel.hidden = false;
  if (data.kind === "assistant" || data.kind === "assistant-replace") {
    // Canonical reply text, mirroring the chat bubble and final-answer.txt.
    // It lives only inside the reply dialog (opened on demand) so the panel
    // stays compact: assistant appends grow it; assistant-replace rewrites
    // it wholesale. The timeline body keeps only a marker for the event.
    // Streaming stays plain text; markdown rendering happens at turn end.
    if (consoleAnswerOpen) consoleAnswerOpen.hidden = false;
    if (consoleAnswerBody) {
      consoleAnswerBody.classList.remove("md-rendered");
      if (data.kind === "assistant-replace") {
        consoleAnswerRawById.set(messageId, data.text);
      } else {
        consoleAnswerRawById.set(messageId, (consoleAnswerRawById.get(messageId) || "") + data.text);
      }
      consoleAnswerBody.textContent = consoleAnswerRawById.get(messageId) || "";
      consoleAnswerBody.scrollTop = consoleAnswerBody.scrollHeight;
    }
    if (data.kind === "assistant-replace") {
      queueConsoleText(`\n[assistant-replace] ${new Date().toISOString()}\n`);
    }
    syncConsoleButtons(messageId);
    return;
  }
  queueConsoleText(data.text.endsWith("\n") ? data.text : `${data.text}\n`);
  syncConsoleButtons(messageId);
}

/** Console timeline: appended in one batch per frame, never re-copied whole. */
const CONSOLE_MAX_CHARS = 300_000;
const CONSOLE_KEEP_CHARS = 200_000;
let consolePending = "";
let consoleFrame = 0;
let consoleChars = 0;

function queueConsoleText(text) {
  if (!text) return;
  consolePending += text;
  if (!consoleFrame) consoleFrame = requestAnimationFrame(flushConsoleText);
}

function flushConsoleText() {
  consoleFrame = 0;
  if (!consoleBody || !consolePending) return;
  const chunk = consolePending;
  consolePending = "";
  // Layout is only read when the timeline is visible.
  const visible = !consoleBody.hidden;
  const atBottom =
    visible && consoleBody.scrollHeight - consoleBody.scrollTop - consoleBody.clientHeight < 40;
  consoleBody.appendChild(document.createTextNode(chunk));
  consoleChars += chunk.length;
  if (consoleChars > CONSOLE_MAX_CHARS) {
    // Rare trim (~every 100k chars) keeps the DOM bounded.
    consoleBody.textContent = consoleBody.textContent.slice(-CONSOLE_KEEP_CHARS);
    consoleChars = consoleBody.textContent.length;
  }
  if (atBottom) consoleBody.scrollTop = consoleBody.scrollHeight;
}

function clearConsoleText() {
  if (consoleFrame) cancelAnimationFrame(consoleFrame);
  consoleFrame = 0;
  consolePending = "";
  consoleChars = 0;
  if (consoleBody) consoleBody.textContent = "";
}

/** Render the finished reply as markdown inside the answer dialog. */
function renderConsoleAnswerMarkdown(messageId) {
  if (!consoleAnswerBody || !messageId) return;
  const meta = messageMeta.get(messageId);
  if (meta?.running) return;
  if (consoleMessageId && consoleMessageId !== messageId) return;
  const raw =
    consoleMessageId === messageId
      ? consoleAnswerRawById.get(messageId) || meta?.text || ""
      : meta?.text || "";
  if (!raw) return;
  if (consoleMessageId === messageId) consoleAnswerRawById.set(messageId, raw);
  consoleAnswerBody.innerHTML = renderMarkdownSafe(raw);
  consoleAnswerBody.classList.add("md-rendered");
}

function resetConsolePanel() {
  consoleMessageId = null;
  consoleCapturing = false;
  consoleAnswerRawById.clear();
  if (consolePanel) consolePanel.hidden = true;
  clearConsoleText();
  if (consoleAnswerBody) {
    consoleAnswerBody.textContent = "";
    consoleAnswerBody.classList.remove("md-rendered");
  }
  if (consoleAnswerOpen) consoleAnswerOpen.hidden = true;
  if (consoleAnswerDialog?.open) consoleAnswerDialog.close();
  if (consoleBadge) consoleBadge.hidden = true;
}

consoleToggle?.addEventListener("click", () => {
  if (!consoleBody) return;
  const opening = consoleBody.hidden;
  consoleBody.hidden = !opening;
  consolePanel?.classList.toggle("console-open", opening);
  // Scroll was not tracked while hidden: land on the latest line.
  if (opening) consoleBody.scrollTop = consoleBody.scrollHeight;
});

consoleAnswerOpen?.addEventListener("click", () => {
  if (consoleAnswerDialog && !consoleAnswerDialog.open) consoleAnswerDialog.showModal();
});
consoleAnswerClose?.addEventListener("click", () => {
  if (consoleAnswerDialog?.open) consoleAnswerDialog.close();
});

/** @type {ReturnType<typeof setTimeout> | null} */
let consoleCopyResetTimer = null;
consoleAnswerCopy?.addEventListener("click", async () => {
  // Raw markdown, not the rendered dialog text.
  const text =
    (consoleMessageId ? consoleAnswerRawById.get(consoleMessageId) : "") ||
    messageMeta.get(consoleMessageId)?.text ||
    consoleAnswerBody?.textContent ||
    "";
  if (!text) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // Fallback for contexts without the async clipboard API.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
  }
  if (!ok) return;
  consoleAnswerCopy.textContent = t("console.copied");
  if (consoleCopyResetTimer) clearTimeout(consoleCopyResetTimer);
  consoleCopyResetTimer = setTimeout(() => {
    consoleAnswerCopy.textContent = t("console.copy");
    consoleCopyResetTimer = null;
  }, 1500);
});
consoleAnswerDialog?.addEventListener("click", (ev) => {
  // Click on the backdrop itself (outside the card) closes the dialog.
  if (ev.target === consoleAnswerDialog) consoleAnswerDialog.close();
});

function appendSystem(text) {
  const el = document.createElement("div");
  el.className = "bubble system";
  el.textContent = text;
  messagesEl.appendChild(el);
  scrollToBottomIfPinned();
  return el;
}

/** Render markdown into a finished assistant bubble (streaming stays plain). */
function renderFinalBubble(messageId) {
  const meta = messageMeta.get(messageId);
  if (!meta || meta.role !== "assistant" || meta.running) return;
  const el = bubbleById.get(messageId);
  const body = el?.querySelector(".bubble-body");
  if (!body || !meta.text) return;
  body.innerHTML = renderMarkdownSafe(meta.text);
  body.classList.add("md-rendered");
}

function ensureBubble(message, opts = {}) {
  let el = bubbleById.get(message.id);
  if (el) {
    if (message.text != null) {
      const body = el.querySelector(".bubble-body");
      if (body && message.replaceText) body.textContent = message.text;
      else if (
        body &&
        message.running &&
        message.text.length > (body.textContent || "").length
      ) {
        body.textContent = message.text;
        const meta = messageMeta.get(message.id);
        if (meta) {
          meta.text = message.text;
          messageMeta.set(message.id, meta);
        }
      }
    }
    if (message.consoleLog) {
      const meta = messageMeta.get(message.id);
      if (meta) {
        meta.consoleLog = message.consoleLog;
        messageMeta.set(message.id, meta);
      }
    }
    if (message.run) {
      const meta = messageMeta.get(message.id);
      if (meta) {
        meta.run = message.run;
        messageMeta.set(message.id, meta);
      }
      syncRunPanel(message.id);
    }
    syncDeleteControl(message.id);
    if (message.role === "assistant") syncConsoleButtons(message.id);
    if (message.role === "assistant" && !message.running) renderFinalBubble(message.id);
    return el;
  }

  el = document.createElement("div");
  el.className = `bubble ${message.role}`;
  el.dataset.messageId = message.id;

  if (message.role === "user" || message.role === "assistant") {
    const head = document.createElement("div");
    head.className = "bubble-head";
    const author = document.createElement("div");
    author.className = "bubble-author";
    author.textContent =
      message.role === "assistant" ? t("meta.agent") : message.displayName || t("meta.user");
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ghost bubble-delete";
    del.textContent = t("delete.button");
    del.hidden = Boolean(message.running);
    del.addEventListener("click", (e) => {
      e.preventDefault();
      openDeleteMessageDialog(message.id);
    });
    head.appendChild(author);
    head.appendChild(del);
    el.appendChild(head);
  }

  const body = document.createElement("div");
  body.className = "bubble-body";
  body.textContent = message.text || "";
  el.appendChild(body);

  const metaEl = document.createElement("div");
  metaEl.className = "bubble-meta";
  if (message.role === "assistant") {
    const foot = document.createElement("div");
    foot.className = "bubble-foot";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "ghost bubble-copy";
    copy.textContent = t("copy.button");
    copy.hidden = Boolean(message.running);
    copy.addEventListener("click", (e) => {
      e.preventDefault();
      void copyBubbleText(message.id, copy);
    });
    foot.appendChild(metaEl);
    foot.appendChild(copy);
    el.appendChild(foot);
  } else {
    el.appendChild(metaEl);
  }

  const parent = opts.parent || messagesEl;
  parent.appendChild(el);
  bubbleById.set(message.id, el);

  messageMeta.set(message.id, {
    role: message.role,
    displayName: message.displayName,
    createdAt: message.createdAt,
    completedAt: message.completedAt,
    durationMs: message.durationMs,
    startedBy: message.startedBy,
    status: message.status,
    running: Boolean(message.running),
    text: message.text || "",
    consoleLog: message.consoleLog,
    run: message.run,
  });
  updateBubbleMeta(message.id);

  if (Array.isArray(message.artifactPaths)) {
    for (const p of message.artifactPaths) addDownloadButton(message.id, p);
  }
  if (message.role === "assistant") syncConsoleButtons(message.id);
  if (message.role === "assistant") syncRunPanel(message.id);
  if (message.role === "assistant" && !message.running) renderFinalBubble(message.id);

  if (!opts.skipScroll) scrollToBottomIfPinned();
  return el;
}

function setBubbleText(messageId, text) {
  const el = bubbleById.get(messageId);
  if (!el) {
    ensureBubble({ id: messageId, role: "assistant", text });
    return;
  }
  const body = el.querySelector(".bubble-body");
  if (body) body.textContent = text;
  const meta = messageMeta.get(messageId) || { role: "assistant" };
  meta.text = text;
  messageMeta.set(messageId, meta);
  scrollToBottomIfPinned();
}

function appendToken(messageId, chunk, extra = {}) {
  let el = bubbleById.get(messageId);
  if (!el) {
    el = ensureBubble({
      id: messageId,
      role: "assistant",
      text: "",
      createdAt: extra.startedAt || Date.now(),
      startedBy: extra.startedBy,
      running: true,
    });
  }
  if (chunk) {
    const body = el.querySelector(".bubble-body");
    if (body) body.textContent += chunk;
  }
  const meta = messageMeta.get(messageId) || { role: "assistant" };
  meta.running = extra.running !== false;
  if (extra.startedAt) meta.createdAt = extra.startedAt;
  if (extra.startedBy) meta.startedBy = extra.startedBy;
  messageMeta.set(messageId, meta);
  updateBubbleMeta(messageId);
  scrollToBottomIfPinned();
}

function renderChips() {
  chipsEl.innerHTML = "";
  pendingFiles.forEach((file, index) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = file.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      pendingFiles.splice(index, 1);
      renderChips();
    });
    chip.appendChild(remove);
    chipsEl.appendChild(chip);
  });
}

function stopTurnClock() {
  if (turnClockTimer) {
    clearInterval(turnClockTimer);
    turnClockTimer = null;
  }
  if (liveElapsedTimer) {
    clearInterval(liveElapsedTimer);
    liveElapsedTimer = null;
  }
  turnStartedAt = null;
  turnClock.textContent = "";
}

function startTurnClock(startedAt) {
  turnStartedAt = startedAt || Date.now();
  const tick = () => {
    if (!turnStartedAt) return;
    turnClock.textContent = t("ui.turn", { duration: formatDuration(Date.now() - turnStartedAt) });
    for (const [id, meta] of messageMeta) {
      if (meta.running) updateBubbleMeta(id);
    }
  };
  tick();
  if (turnClockTimer) clearInterval(turnClockTimer);
  turnClockTimer = setInterval(tick, 1000);
}

function updateBusyLabel() {
  if (roomBusy && busyByCurrent?.displayName) {
    busyLabel.hidden = false;
    busyLabel.textContent = t("ui.replyingBy", { name: busyByCurrent.displayName });
  } else if (roomBusy) {
    busyLabel.hidden = false;
    busyLabel.textContent = t("ui.replying");
  } else if (cursorWorking) {
    busyLabel.hidden = false;
    busyLabel.textContent = t("ui.cursorWorking");
  } else {
    busyLabel.hidden = true;
    busyLabel.textContent = "";
  }
}

function setCursorWorkingState(working) {
  cursorWorking = Boolean(working);
  // Send stays enabled while Cursor works: the server re-inspects the
  // window on submit and either rejects (409) or clears a stale flag.
  // Disabling here deadlocked the UI once the flag got stuck.
  sendBtn.disabled = roomBusy;
  clearHistoryBtn.disabled = roomBusy || cursorWorking;
  updateBusyLabel();
}

function setBusy(busy, by, reason = "") {
  roomBusy = Boolean(busy);
  busyByCurrent = by || null;
  sendBtn.disabled = roomBusy;
  clearHistoryBtn.disabled = roomBusy || cursorWorking;
  if (newConversationBtn) newConversationBtn.disabled = roomBusy;
  if (releaseBtn) releaseBtn.hidden = !roomBusy;
  console.debug(
    `[ui] setBusy busy=${roomBusy} by=${by?.displayName ?? "-"} reason=${reason || "-"}`,
  );
  updateBusyLabel();
  if (!roomBusy) {
    renderActivity([]);
    stopTurnClock();
    closeStopTurnDialog();
  }
}

function renderPresence(members) {
  if (!Array.isArray(members) || members.length === 0) {
    presenceLabel.textContent = t("ui.offline");
    return;
  }
  presenceLabel.textContent = t("ui.online", {
    names: members.map((m) => m.displayName).join(", "),
  });
}

function hideDecisionCard() {
  currentDecision = null;
  decisionSubmitting = false;
  if (decisionHideTimer) {
    clearTimeout(decisionHideTimer);
    decisionHideTimer = null;
  }
  decisionCard.hidden = true;
  decisionTitle.textContent = "";
  decisionPrompt.textContent = "";
  decisionPrompt.hidden = true;
  decisionOptions.replaceChildren();
  decisionStatus.hidden = true;
  decisionStatus.textContent = "";
}

// ---- Agent questions (daemon backend): choose, Confirm, remembered in this browser ----
const DECISION_STORE_PREFIX = "bridgeDecision:";
const DECISION_STORE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function decisionStoreKey(decision) {
  return `${DECISION_STORE_PREFIX}${currentRoom}:${decision.interactionId}`;
}

function readDecisionStore(decision) {
  try {
    const raw = localStorage.getItem(decisionStoreKey(decision));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeDecisionStore(decision, patch) {
  try {
    const prev = readDecisionStore(decision) || {};
    localStorage.setItem(
      decisionStoreKey(decision),
      JSON.stringify({ ...prev, ...patch, updatedAt: Date.now() }),
    );
  } catch {
    /* storage full or blocked: the choice still works, it just is not remembered */
  }
}

/** Drops remembered decisions older than 7 days (run once on page load). */
function pruneDecisionStore() {
  try {
    const now = Date.now();
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(DECISION_STORE_PREFIX)) continue;
      let at = 0;
      try {
        at = JSON.parse(localStorage.getItem(key) || "{}").updatedAt || 0;
      } catch {
        at = 0;
      }
      if (!at || now - at > DECISION_STORE_TTL_MS) localStorage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
}

let decisionSelection = {};

function decisionQuestionsComplete(decision) {
  return decision.questions.every((q) => (decisionSelection[q.id] || []).length > 0);
}

function decisionChoiceLabels(decision, selection) {
  return decision.questions
    .map((q) =>
      q.options
        .filter((o) => (selection[q.id] || []).includes(o.id))
        .map((o) => o.label)
        .join(", "),
    )
    .filter(Boolean)
    .join(" · ");
}

function renderQuestionDecision(decision) {
  const stored = readDecisionStore(decision) || {};
  decisionSelection = {};
  // Restore the draft, dropping options the question no longer has.
  for (const q of decision.questions) {
    const saved = Array.isArray(stored.draft?.[q.id]) ? stored.draft[q.id] : [];
    const valid = saved.filter((id) => q.options.some((o) => o.id === id));
    if (valid.length) decisionSelection[q.id] = q.allowMultiple ? valid : [valid[0]];
  }

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "decision-confirm";
  confirmBtn.textContent = t("decision.confirm");
  const skipBtn = document.createElement("button");
  skipBtn.type = "button";
  skipBtn.className = "decision-skip secondary";
  skipBtn.textContent = t("decision.skip");

  const refresh = () => {
    confirmBtn.disabled = decisionSubmitting || !decisionQuestionsComplete(decision);
    skipBtn.disabled = decisionSubmitting;
    for (const input of decisionOptions.querySelectorAll("input[data-q]")) {
      input.checked = (decisionSelection[input.dataset.q] || []).includes(input.dataset.o);
      input.disabled = decisionSubmitting;
    }
  };

  decisionOptions.classList.add("decision-questions");
  for (const q of decision.questions) {
    const box = document.createElement("fieldset");
    box.className = "decision-question";
    if (decision.questions.length > 1 || q.prompt !== decision.prompt) {
      const legend = document.createElement("legend");
      legend.textContent = q.prompt;
      box.appendChild(legend);
    }
    for (const option of q.options) {
      const row = document.createElement("label");
      row.className = "decision-choice";
      const input = document.createElement("input");
      input.type = q.allowMultiple ? "checkbox" : "radio";
      input.name = `dq-${q.id}`;
      input.dataset.q = q.id;
      input.dataset.o = option.id;
      input.addEventListener("change", () => {
        const cur = decisionSelection[q.id] || [];
        if (q.allowMultiple) {
          decisionSelection[q.id] = input.checked ? [...cur, option.id] : cur.filter((id) => id !== option.id);
        } else {
          decisionSelection[q.id] = input.checked ? [option.id] : [];
        }
        writeDecisionStore(decision, { draft: decisionSelection });
        refresh();
      });
      const text = document.createElement("span");
      text.textContent = option.label;
      row.append(input, text);
      box.appendChild(row);
    }
    decisionOptions.appendChild(box);
  }

  const actions = document.createElement("div");
  actions.className = "decision-actions";
  actions.append(confirmBtn, skipBtn);
  decisionOptions.appendChild(actions);

  confirmBtn.addEventListener("click", () => {
    if (!decisionQuestionsComplete(decision)) return;
    void submitQuestionDecision(decision, {
      answers: decision.questions.map((q) => ({ questionId: q.id, optionIds: decisionSelection[q.id] })),
    }, refresh);
  });
  skipBtn.addEventListener("click", () => {
    void submitQuestionDecision(decision, { skip: true }, refresh);
  });
  refresh();
}

async function submitQuestionDecision(decision, payload, refresh) {
  if (decisionSubmitting) return;
  decisionSubmitting = true;
  decisionStatus.hidden = true;
  refresh();
  try {
    const res = await fetch(`/api/decision?${roomQuery()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      location.href = "/";
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t("decision.sendFailed"));
    if (!payload.skip) {
      // Confirmed: remember what this browser chose (replaces the draft).
      writeDecisionStore(decision, {
        confirmed: { labels: data.label || decisionChoiceLabels(decision, decisionSelection), at: Date.now() },
        draft: undefined,
      });
    }
  } catch (err) {
    decisionSubmitting = false;
    decisionStatus.hidden = false;
    decisionStatus.textContent = err instanceof Error ? err.message : t("decision.sendFailed");
    refresh();
  }
}

function renderDecision(decision) {
  if (decisionHideTimer) {
    clearTimeout(decisionHideTimer);
    decisionHideTimer = null;
  }
  if (!decision || !Array.isArray(decision.options) || decision.options.length === 0) {
    hideDecisionCard();
    return;
  }
  currentDecision = decision;
  decisionSubmitting = false;
  decisionCard.hidden = false;
  decisionTitle.textContent =
    decision.kind === "question" ? t("decision.questionTitle") : t("decision.approvalTitle");
  const prompt = typeof decision.prompt === "string" ? decision.prompt.trim() : "";
  decisionPrompt.textContent = prompt;
  decisionPrompt.hidden = !prompt;
  decisionStatus.hidden = false;
  decisionStatus.textContent = t("decision.waiting");
  decisionOptions.replaceChildren();
  decisionOptions.classList.remove("decision-questions");
  if (decision.interactionId && Array.isArray(decision.questions) && decision.questions.length) {
    renderQuestionDecision(decision);
    return;
  }
  for (const option of decision.options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = option.label;
    btn.dataset.optionId = option.id;
    btn.addEventListener("click", () => {
      void submitDecision(option.id);
    });
    decisionOptions.appendChild(btn);
  }
}

function renderDecisionResolved(data) {
  const by = typeof data?.by === "string" ? data.by : "";
  const optionId = typeof data?.optionId === "string" ? data.optionId : "";
  const isQuestionCard = Boolean(currentDecision?.interactionId);
  // Daemon cards report the readable choice in optionId ("skip" when skipped).
  const label = isQuestionCard
    ? optionId
    : currentDecision?.options?.find((option) => option.id === optionId)?.label || optionId;
  for (const el of decisionOptions.querySelectorAll("button, input")) {
    el.disabled = true;
  }
  decisionSubmitting = false;
  if (!by || data?.dismissed) {
    decisionStatus.hidden = false;
    decisionStatus.textContent = t("decision.dismissed");
  } else if (isQuestionCard && optionId === "skip") {
    decisionStatus.hidden = false;
    decisionStatus.textContent = t("decision.skippedBy", { name: by });
  } else if (isQuestionCard && by === myDisplayName) {
    decisionStatus.hidden = false;
    decisionStatus.textContent = t("decision.youChose", { choice: label });
  } else {
    decisionStatus.hidden = false;
    decisionStatus.textContent = t("decision.resolvedBy", { name: by, choice: label });
  }
  if (decisionHideTimer) clearTimeout(decisionHideTimer);
  decisionHideTimer = setTimeout(() => {
    hideDecisionCard();
  }, 4000);
}

async function submitDecision(optionId) {
  if (!currentDecision || decisionSubmitting) return;
  decisionSubmitting = true;
  decisionStatus.hidden = true;
  decisionStatus.textContent = "";
  for (const btn of decisionOptions.querySelectorAll("button")) {
    btn.disabled = true;
  }
  try {
    const res = await fetch(`/api/decision?${roomQuery()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId }),
    });
    if (res.status === 401) {
      location.href = "/";
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || t("decision.failed"));
    }
  } catch (err) {
    decisionSubmitting = false;
    decisionStatus.hidden = false;
    decisionStatus.textContent = err instanceof Error ? err.message : t("decision.failed");
    for (const btn of decisionOptions.querySelectorAll("button")) {
      btn.disabled = false;
    }
  }
}

function renderActivity(lines, elapsedMs) {
  const list = Array.isArray(lines) ? lines.filter(Boolean) : [];
  const awaitingFinal = list.some((l) =>
    /aguardando resposta final|waiting for (the )?final reply/i.test(l),
  );
  for (const [id, meta] of messageMeta) {
    if (meta.role !== "assistant" || !meta.running) continue;
    if (Boolean(meta.awaitingFinal) === awaitingFinal) continue;
    meta.awaitingFinal = awaitingFinal;
    messageMeta.set(id, meta);
    updateBubbleMeta(id);
  }
  if (list.length === 0) {
    activityPanel.hidden = true;
    activityBody.textContent = "";
    return;
  }
  activityPanel.hidden = false;
  activityBody.textContent = list.join("\n");
  if (elapsedMs != null && turnStartedAt == null) {
    turnClock.textContent = t("ui.turn", { duration: formatDuration(elapsedMs) });
  }
}

function showTyping(displayName) {
  if (!displayName) {
    typingLabel.hidden = true;
    typingLabel.textContent = "";
    return;
  }
  typingLabel.hidden = false;
  typingLabel.textContent = t("ui.typing", { name: displayName });
  if (typingHideTimer) clearTimeout(typingHideTimer);
  typingHideTimer = setTimeout(() => {
    typingLabel.hidden = true;
    typingLabel.textContent = "";
  }, 2500);
}

function applySnapshot(snapshot) {
  messagesEl.innerHTML = "";
  bubbleById.clear();
  messageMeta.clear();
  downloadsByMessage.clear();
  resetConsolePanel();
  if (historyLoader) messagesEl.appendChild(historyLoader);

  const page = snapshot.messages || [];
  historyHasMore = Boolean(snapshot.historyHasMore);
  oldestLoadedId = firstHistoryId(page);
  loadingOlder = false;
  syncHistoryLoader();

  for (const msg of page) {
    if (msg.role === "system") appendSystem(msg.text);
    else ensureBubble(msg, { skipScroll: true });
  }

  for (const msg of page) {
    if (msg.role !== "assistant") continue;
    for (const p of msg.artifactPaths || []) addDownloadButton(msg.id, p);
  }

  renderPresence(snapshot.members || []);
  setBusy(snapshot.busy, snapshot.busyBy, "snapshot");
  setCursorWorkingState(snapshot.cursorWorking);
  renderActivity([]);
  renderDecision(snapshot.pendingDecision || null);
  rtc.handleEvent("snapshot", snapshot);

  if (snapshot.busy && snapshot.streamingMessageId) {
    // Resume the in-flight bubble from the progressive snapshot: partial
    // text already saved server-side, no duplication with the token stream.
    const active = snapshot.activeRun;
    ensureBubble({
      id: snapshot.streamingMessageId,
      role: "assistant",
      text: active?.text || "",
      running: true,
      createdAt: active?.createdAt || Date.now(),
      startedBy: active?.startedBy || snapshot.busyBy?.displayName,
      run: active?.run,
    }, { skipScroll: true });
    if (active?.run) syncRunPanel(snapshot.streamingMessageId);
    startTurnClock(active?.createdAt || Date.now());
  }

  if (page.length === 0) {
    appendSystem(t("ui.emptyRoom"));
  }

  syncHistoryLoader();
  scrollToBottom(true);
}

async function publishDraft(text) {
  try {
    await fetch(`/api/draft?${roomQuery()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (err) {
    console.warn("[ui] draft publish failed", err);
  }
}

function scheduleDraftPublish() {
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    draftTimer = null;
    void publishDraft(textEl.value);
  }, 120);
}

function connectEvents() {
  if (roomEvents) {
    roomEvents.close();
    roomEvents = null;
  }
  const es = new EventSource(`/api/events?${roomQuery()}`);
  roomEvents = es;

  es.addEventListener("snapshot", (ev) => {
    try {
      applySnapshot(JSON.parse(ev.data));
    } catch (err) {
      console.error(err);
    }
  });

  for (const name of ["rtc_peer_joined", "rtc_peer_left", "rtc_peers", "rtc_signal"]) {
    es.addEventListener(name, (ev) => {
      try {
        rtc.handleEvent(name, JSON.parse(ev.data));
        updateLiveControls();
      } catch (err) {
        console.warn(`[rtc] ${name}`, err);
      }
    });
  }

  es.addEventListener("presence", (ev) => {
    try {
      renderPresence(JSON.parse(ev.data).members || []);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("busy", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      setBusy(data.busy, data.by, "sse-busy");
      setCursorWorkingState(data.cursorWorking);
      if (data.busy) startTurnClock(Date.now());
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("user_message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      pinToBottom = true;
      ensureBubble(msg);
      scrollToBottom(true);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("system_message", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      pinToBottom = true;
      appendSystem(msg.text || "");
      scrollToBottom(true);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("assistant_token", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.startedAt && !turnStartedAt) startTurnClock(data.startedAt);
      appendToken(data.messageId, data.text || "", data);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("assistant_replace", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      setBubbleText(data.messageId, data.text || "");
      const meta = messageMeta.get(data.messageId) || { role: "assistant" };
      meta.run = data.run || meta.run;
      meta.running = true;
      if (data.startedAt) meta.createdAt = data.startedAt;
      if (data.startedBy) meta.startedBy = data.startedBy;
      messageMeta.set(data.messageId, meta);
      updateBubbleMeta(data.messageId);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("run_update", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (!data?.messageId || !data.run) return;
      const meta = messageMeta.get(data.messageId) || { role: "assistant" };
      meta.run = data.run;
      messageMeta.set(data.messageId, meta);
      syncRunPanel(data.messageId);
      updateBubbleMeta(data.messageId);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("assistant_done", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.message) {
        setBubbleText(data.message.id, data.message.text || "");
        messageMeta.set(data.message.id, {
          role: "assistant",
          createdAt: data.message.createdAt,
          completedAt: data.message.completedAt,
          durationMs: data.message.durationMs,
          startedBy: data.message.startedBy,
          status: data.message.status || data.result?.status,
          running: false,
          text: data.message.text || "",
          consoleLog: data.message.consoleLog,
          run: data.message.run,
        });
        updateBubbleMeta(data.message.id);
        ensureBubble(data.message);
        syncRunPanel(data.message.id);
        renderFinalBubble(data.message.id);
        renderConsoleAnswerMarkdown(data.message.id);
        if (Array.isArray(data.message.artifactPaths)) {
          for (const p of data.message.artifactPaths) addDownloadButton(data.message.id, p);
        }
        syncConsoleButtons(data.message.id);
        syncConsolePanel(data.message.id, data.message.consoleLog);
      }
      if (!currentDecision) {
        setBusy(false, null, "assistant_done");
        renderActivity([]);
      }
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("status", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.code === "opening_window" && data.message) appendSystem(data.message);
      else if (data.message) console.debug("[status]", data.message);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("agent_activity", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      renderActivity(data.lines || [], data.elapsedMs);
      if (data.startedAt) startTurnClock(data.startedAt);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("console_chunk", (ev) => {
    try {
      appendConsoleChunk(JSON.parse(ev.data));
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("console_updated", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      const meta = messageMeta.get(data.messageId);
      if (meta) {
        meta.consoleLog = data.consoleLog;
        meta.running = false;
        messageMeta.set(data.messageId, meta);
      }
      renderFinalBubble(data.messageId);
      renderConsoleAnswerMarkdown(data.messageId);
      syncConsoleButtons(data.messageId);
      syncConsolePanel(data.messageId, data.consoleLog);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("decision", (ev) => {
    try {
      renderDecision(JSON.parse(ev.data));
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("decision_resolved", (ev) => {
    try {
      renderDecisionResolved(JSON.parse(ev.data));
    } catch {
      hideDecisionCard();
    }
  });

  es.addEventListener("composer_draft", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (!data || data.clientId === myClientId) return;
      showTyping(data.displayName);
      if (localTyping && document.activeElement === textEl) return;
      applyingRemoteDraft = true;
      textEl.value = typeof data.text === "string" ? data.text : "";
      applyingRemoteDraft = false;
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("artifact", (ev) => {
    try {
      const art = JSON.parse(ev.data);
      const messageId =
        art.messageId ||
        [...messageMeta.entries()].reverse().find(([, m]) => m.role === "assistant" && m.running)?.[0];
      if (messageId) addDownloadButton(messageId, art.path, art.kind);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("message_deleted", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      applyMessageDeleted(data.id, data.deletedBy);
    } catch {
      /* ignore */
    }
  });

  es.addEventListener("history_cleared", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      applyHistoryCleared(data.clearedBy);
    } catch {
      applyHistoryCleared("");
    }
  });

  es.addEventListener("room_error", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      appendSystem(data.error || t("ui.roomError"));
      if (data.messageId) {
        const meta = messageMeta.get(data.messageId);
        if (meta) {
          meta.running = false;
          meta.status = "error";
          meta.completedAt = Date.now();
          if (meta.createdAt) meta.durationMs = meta.completedAt - meta.createdAt;
          messageMeta.set(data.messageId, meta);
          updateBubbleMeta(data.messageId);
        }
        // Even on error/timeout the capture on disk stays downloadable.
        syncConsoleButtons(data.messageId);
        syncConsolePanel(data.messageId, messageMeta.get(data.messageId)?.consoleLog);
      }
      if (!currentDecision) {
        setBusy(false, null, "room_error");
        renderActivity([]);
      }
    } catch {
      appendSystem(t("ui.roomError"));
      if (!currentDecision) setBusy(false, null, "room_error-parse");
    }
  });

  es.onerror = () => {
    console.warn("[events] connection interrupted; reconnecting…");
  };

  return es;
}

filesEl.addEventListener("change", () => {
  const selected = Array.from(filesEl.files || []);
  pendingFiles = pendingFiles.concat(selected);
  filesEl.value = "";
  renderChips();
});

textEl.addEventListener("focus", () => {
  localTyping = true;
});

textEl.addEventListener("blur", () => {
  localTyping = false;
  void publishDraft(textEl.value);
});

textEl.addEventListener("input", () => {
  if (applyingRemoteDraft) return;
  localTyping = true;
  scheduleDraftPublish();
});

textEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    form.requestSubmit();
  }
});

function syncDeleteControl(messageId) {
  const el = bubbleById.get(messageId);
  if (!el) return;
  const btn = el.querySelector(".bubble-delete");
  if (!btn) return;
  btn.hidden = Boolean(messageMeta.get(messageId)?.running);
}

const copyResetTimers = new WeakMap();

function syncCopyControl(messageId) {
  const el = bubbleById.get(messageId);
  if (!el) return;
  const btn = el.querySelector(".bubble-copy");
  if (!btn) return;
  btn.hidden = Boolean(messageMeta.get(messageId)?.running);
}

function flashCopyLabel(btn, key) {
  const prev = copyResetTimers.get(btn);
  if (prev) clearTimeout(prev);
  btn.textContent = t(key);
  const timer = setTimeout(() => {
    btn.textContent = t("copy.button");
    copyResetTimers.delete(btn);
  }, 1500);
  copyResetTimers.set(btn, timer);
}

function fallbackCopy(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("copy failed");
}

async function copyBubbleText(messageId, btn) {
  const el = bubbleById.get(messageId);
  // Copy the original markdown, not the rendered bubble HTML.
  const text =
    messageMeta.get(messageId)?.text || el?.querySelector(".bubble-body")?.textContent || "";
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      fallbackCopy(text);
    }
    flashCopyLabel(btn, "copy.done");
  } catch {
    try {
      fallbackCopy(text);
      flashCopyLabel(btn, "copy.done");
    } catch {
      flashCopyLabel(btn, "copy.failed");
    }
  }
}

function applyMessageDeleted(messageId, deletedBy) {
  const el = bubbleById.get(messageId);
  if (el) el.remove();
  bubbleById.delete(messageId);
  messageMeta.delete(messageId);
  downloadsByMessage.delete(messageId);
  if (pendingDeleteId === messageId) pendingDeleteId = null;
  if (deletedBy) appendSystem(t("delete.done", { name: deletedBy }));
}

function closeDeleteMessageDialog() {
  pendingDeleteId = null;
  if (typeof deleteMessageDialog.close === "function") {
    deleteMessageDialog.close();
  }
}

function openDeleteMessageDialog(messageId) {
  const meta = messageMeta.get(messageId);
  if (!messageId || meta?.running) return;
  pendingDeleteId = messageId;
  deleteMessageError.hidden = true;
  deleteMessageError.textContent = "";
  deleteMessageConfirm.disabled = false;
  if (typeof deleteMessageDialog.showModal === "function") {
    deleteMessageDialog.showModal();
  }
}

deleteMessageCancel.addEventListener("click", () => {
  closeDeleteMessageDialog();
});

deleteMessageDialog.addEventListener("click", (ev) => {
  if (ev.target === deleteMessageDialog) closeDeleteMessageDialog();
});

deleteMessageConfirm.addEventListener("click", async () => {
  const id = pendingDeleteId;
  if (!id) return;
  deleteMessageError.hidden = true;
  deleteMessageConfirm.disabled = true;
  try {
    const res = await fetch(`/api/history/delete?${roomQuery()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      location.href = "/";
      return;
    }
    if (!res.ok) {
      throw new Error(data.error || t("delete.failed"));
    }
    closeDeleteMessageDialog();
  } catch (err) {
    deleteMessageError.textContent = err instanceof Error ? err.message : t("delete.failed");
    deleteMessageError.hidden = false;
  } finally {
    deleteMessageConfirm.disabled = false;
  }
});

function applyHistoryCleared(clearedBy) {
  closeDeleteMessageDialog();
  messagesEl.innerHTML = "";
  bubbleById.clear();
  messageMeta.clear();
  downloadsByMessage.clear();
  historyHasMore = false;
  oldestLoadedId = null;
  loadingOlder = false;
  if (historyLoader) messagesEl.appendChild(historyLoader);
  syncHistoryLoader();
  renderActivity([]);
  stopTurnClock();
  appendSystem(t("clear.done", { name: clearedBy || t("meta.user") }));
  scrollToBottom(true);
}

function closeClearHistoryDialog() {
  if (typeof clearHistoryDialog.close === "function") {
    clearHistoryDialog.close();
  }
}

clearHistoryBtn.addEventListener("click", () => {
  if (roomBusy) return;
  clearHistoryError.hidden = true;
  clearHistoryError.textContent = "";
  clearHistoryConfirm.disabled = false;
  if (typeof clearHistoryDialog.showModal === "function") {
    clearHistoryDialog.showModal();
  }
});

clearHistoryCancel.addEventListener("click", () => {
  closeClearHistoryDialog();
});

clearHistoryDialog.addEventListener("click", (ev) => {
  if (ev.target === clearHistoryDialog) closeClearHistoryDialog();
});

clearHistoryConfirm.addEventListener("click", async () => {
  clearHistoryError.hidden = true;
  clearHistoryConfirm.disabled = true;
  try {
    const res = await fetch(`/api/history/clear?${roomQuery()}`, { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      location.href = "/";
      return;
    }
    if (!res.ok) {
      throw new Error(data.error || t("clear.failed"));
    }
    closeClearHistoryDialog();
  } catch (err) {
    clearHistoryError.textContent = err instanceof Error ? err.message : t("clear.failed");
    clearHistoryError.hidden = false;
  } finally {
    clearHistoryConfirm.disabled = false;
  }
});

logoutBtn.addEventListener("click", async () => {
  try {
    await rtc.leave();
  } catch {
    /* ignore */
  }
  await fetch("/api/logout", { method: "POST" });
  location.href = "/";
});

async function ensureAuth() {
  const res = await fetch(`/api/me?${roomQuery()}`);
  const data = await res.json();
  if (!data.authenticated) {
    location.href = "/";
    return null;
  }
  myClientId = data.clientId;
  myDisplayName = data.displayName;
  pruneDecisionStore();
  myRole = data.role || "member";
  bridgeBackend = data.backend || "";
  // Agent runs (SDK or daemon) can be stopped ("Parar"); CDP only releases the window watch.
  const agentBackend = bridgeBackend === "sdk" || bridgeBackend === "daemon";
  if (releaseBtn) {
    releaseBtn.textContent = t(agentBackend ? "chat.stop" : "chat.release");
  }
  if (newConversationBtn) newConversationBtn.hidden = !agentBackend;
  rooms = Array.isArray(data.rooms) ? data.rooms : [];
  liveRoom = data.liveRoom || firstReadyRoom(rooms);
  canPublish = Boolean(data.publish);
  if (!rooms.some((room) => room.id === currentRoom && room.status === "ready")) {
    currentRoom = liveRoom;
    localStorage.setItem("bridgeRoom", currentRoom);
  }
  meLabel.textContent = data.displayName
    ? t("chat.meRoom", { name: data.displayName })
    : t("chat.sharedRoom");
  adminOpenBtn.hidden = myRole !== "admin";
  if (publishBtn) publishBtn.hidden = !canPublish;
  syncLivePanel();
  renderTabs();
  setBusy(data.busy, data.busyBy, "/api/me");
  setCursorWorkingState(data.cursorWorking);
  renderDecision(data.pendingDecision || null);
  return data;
}

function renderTabs() {
  roomTabs.replaceChildren();
  for (const room of rooms) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "room-tab" + (room.id === currentRoom ? " active" : "");
    btn.disabled = room.status !== "ready" && room.id !== currentRoom;
    const label = document.createElement("span");
    label.textContent = room.title || room.id;
    btn.appendChild(label);
    if (room.busy) {
      const dot = document.createElement("span");
      dot.className = "room-tab-busy";
      dot.title = room.busyBy?.displayName ? t("ui.replyingBy", { name: room.busyBy.displayName }) : t("ui.replying");
      btn.appendChild(dot);
    }
    if (room.status === "creating") {
      const note = document.createElement("span");
      note.className = "muted";
      note.textContent = t("admin.creating");
      btn.appendChild(note);
    }
    if (room.status === "error") {
      btn.title = room.statusError || t("admin.tabFailed");
    }
    btn.addEventListener("click", () => {
      if (room.status !== "ready") return;
      void switchRoom(room.id);
    });
    roomTabs.appendChild(btn);
  }
}

async function switchRoom(roomId) {
  if (roomId === currentRoom) return;
  if (currentRoom === liveRoom && roomId !== liveRoom) {
    try {
      await rtc.leave();
    } catch {
      /* ignore */
    }
  }
  currentRoom = roomId;
  localStorage.setItem("bridgeRoom", roomId);
  syncLivePanel();
  hideDecisionCard();
  renderActivity([]);
  stopTurnClock();
  messagesEl.innerHTML = "";
  bubbleById.clear();
  messageMeta.clear();
  downloadsByMessage.clear();
  if (historyLoader) messagesEl.appendChild(historyLoader);
  renderTabs();
  connectEvents();
}

function connectStatus() {
  if (statusEvents) statusEvents.close();
  statusEvents = new EventSource("/api/rooms/events");
  statusEvents.addEventListener("rooms_status", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      const busyById = new Map((data.rooms || []).map((room) => [room.id, room]));
      rooms = rooms.map((room) => {
        const live = busyById.get(room.id);
        return live ? { ...room, busy: live.busy, busyBy: live.busyBy } : room;
      });
      renderTabs();
    } catch {
      /* ignore */
    }
  });
}

function adminError(message) {
  const el = document.getElementById("admin-error");
  el.hidden = !message;
  el.textContent = message || "";
}

async function refreshAdmin() {
  adminError("");
  const [usersRes, meRes, capRes] = await Promise.all([
    fetch("/api/admin/users"),
    fetch("/api/me"),
    fetch("/api/admin/capacity"),
  ]);
  if (usersRes.status === 401 || meRes.status === 401) {
    location.href = "/";
    return;
  }
  const usersData = await usersRes.json().catch(() => ({}));
  const meData = await meRes.json().catch(() => ({}));
  const capData = await capRes.json().catch(() => ({}));
  rooms = Array.isArray(meData.rooms) ? meData.rooms : rooms;
  renderTabs();

  const cap = capData.own || {};
  const shared = capData.shared || {};
  document.getElementById("admin-capacity").textContent = t("admin.capacity", {
    mem: String(cap.memAvailableMb ?? "-"),
    disk: String(cap.diskFreeMb ?? "-"),
    swap: String(cap.swapFreeMb ?? "-"),
    own: cap.level || "-",
    shared: shared.level || "-",
  });

  const userList = document.getElementById("admin-users");
  userList.replaceChildren();
  for (const user of usersData.users || []) {
    const li = document.createElement("li");
    li.textContent = `${user.displayName} (${user.username}) · ${user.role}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ghost";
    del.textContent = t("delete.button");
    del.addEventListener("click", async () => {
      const res = await fetch(`/api/admin/users/${encodeURIComponent(user.id)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        adminError(data.error || t("admin.failed"));
        return;
      }
      await refreshAdmin();
    });
    li.appendChild(del);
    userList.appendChild(li);
  }

  const roomList = document.getElementById("admin-rooms");
  roomList.replaceChildren();
  for (const room of rooms) {
    const li = document.createElement("li");
    li.textContent = `${room.title} · ${room.status}${room.statusError ? ` (${room.statusError})` : ""}`;
    if (room.removable) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "ghost";
      del.textContent = t("delete.button");
      del.addEventListener("click", async () => {
        const res = await fetch(`/api/admin/rooms/${encodeURIComponent(room.id)}`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ force: false, keepFolder: false }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data.detail) {
          const ok = window.confirm(`${data.error}\n\n${data.detail}`);
          if (!ok) return;
          const forced = await fetch(`/api/admin/rooms/${encodeURIComponent(room.id)}`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ force: true, keepFolder: false }),
          });
          if (!forced.ok) {
            const again = await forced.json().catch(() => ({}));
            adminError(again.error || t("admin.failed"));
            return;
          }
        } else if (!res.ok) {
          adminError(data.error || t("admin.failed"));
          return;
        }
        if (currentRoom === room.id) {
          const next = rooms.find((item) => item.id !== room.id && item.status === "ready");
          currentRoom = next?.id || liveRoom;
          localStorage.setItem("bridgeRoom", currentRoom);
        }
        await refreshAdmin();
        connectEvents();
      });
      li.appendChild(del);
    }
    roomList.appendChild(li);
  }
}

adminOpenBtn.addEventListener("click", () => {
  adminDialog.showModal();
  void refreshAdmin();
});
document.getElementById("admin-close").addEventListener("click", () => adminDialog.close());
adminDialog.addEventListener("click", (ev) => {
  if (ev.target === adminDialog) adminDialog.close();
});

document.getElementById("admin-user-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  adminError("");
  const res = await fetch("/api/admin/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: document.getElementById("admin-username").value,
      displayName: document.getElementById("admin-displayname").value,
      password: document.getElementById("admin-password").value,
      role: document.getElementById("admin-role").value,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    adminError(data.error || t("admin.failed"));
    return;
  }
  ev.target.reset();
  await refreshAdmin();
});

document.getElementById("admin-room-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  adminError("");
  const payload = {
    title: document.getElementById("admin-room-title").value,
    sharedDeps: document.getElementById("admin-shared-deps").checked,
    force: false,
  };
  let res = await fetch("/api/admin/rooms", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let data = await res.json().catch(() => ({}));
  if (res.status === 409 && data.capacity && data.capacity.level === "warn") {
    const ok = window.confirm(`${data.error}\n${data.capacity.reason || ""}`);
    if (!ok) return;
    payload.force = true;
    res = await fetch("/api/admin/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    data = await res.json().catch(() => ({}));
  }
  if (!res.ok) {
    const reason = data.capacity?.reason ? ` ${data.capacity.reason}` : "";
    adminError((data.error || t("admin.failed")) + reason);
    return;
  }
  ev.target.reset();
  await refreshAdmin();
});

async function sendMessage(text, files) {
  const formData = new FormData();
  formData.append("text", text);
  formData.append("room", currentRoom);
  for (const file of files) {
    formData.append("files", file, file.name);
  }

  const res = await fetch("/api/chat", {
    method: "POST",
    body: formData,
  });

  if (res.status === 401) {
    location.href = "/";
    return;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
}

if (publishBtn) {
  publishBtn.addEventListener("click", async () => {
    const message = textEl.value.trim();
    if (!message) {
      appendSystem(t("chat.publishNeedMessage"));
      return;
    }
    publishBtn.disabled = true;
    const previous = publishBtn.textContent;
    publishBtn.textContent = t("chat.publishing");
    try {
      const res = await fetch(`/api/publish?${roomQuery()}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, room: currentRoom }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        location.href = "/";
        return;
      }
      if (!res.ok) throw new Error(data.error || t("ui.sendFailed"));
      textEl.value = "";
      void publishDraft("");
    } catch (err) {
      appendSystem(err instanceof Error ? err.message : t("ui.sendFailed"));
    } finally {
      publishBtn.disabled = false;
      publishBtn.textContent = previous;
    }
  });
}

/** Shared cancel call (kept body-identical to the previous direct click). */
async function requestTurnRelease() {
  const res = await fetch(`/api/turn/release?${roomQuery()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ room: currentRoom }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    location.href = "/";
    throw new Error("unauthorized");
  }
  if (!res.ok) throw new Error(data.error || t("chat.releaseFailed"));
  return data;
}

function closeStopTurnDialog() {
  if (stopTurnDialog?.open) stopTurnDialog.close();
  if (stopTurnError) stopTurnError.hidden = true;
}

if (releaseBtn) {
  releaseBtn.addEventListener("click", async () => {
    // SDK mode: the button stops the agent, so confirm first. CDP mode keeps
    // the direct "Liberar" behavior (it only releases the window watch).
    if (bridgeBackend === "sdk" || bridgeBackend === "daemon") {
      if (stopTurnError) stopTurnError.hidden = true;
      stopTurnConfirm.disabled = false;
      if (stopTurnDialog && !stopTurnDialog.open) stopTurnDialog.showModal();
      return;
    }
    releaseBtn.disabled = true;
    try {
      await requestTurnRelease();
    } catch (err) {
      if (err instanceof Error && err.message !== "unauthorized") {
        appendSystem(err.message || t("chat.releaseFailed"));
      }
    } finally {
      releaseBtn.disabled = false;
    }
  });
}

stopTurnCancel?.addEventListener("click", () => closeStopTurnDialog());

stopTurnConfirm?.addEventListener("click", async () => {
  stopTurnConfirm.disabled = true;
  stopTurnCancel.disabled = true;
  if (stopTurnError) stopTurnError.hidden = true;
  try {
    await requestTurnRelease();
    closeStopTurnDialog();
  } catch (err) {
    if (stopTurnError) {
      stopTurnError.hidden = false;
      stopTurnError.textContent =
        err instanceof Error && err.message !== "unauthorized" ? err.message : t("stop.failed");
    }
    stopTurnConfirm.disabled = false;
    stopTurnCancel.disabled = false;
  }
});

stopTurnDialog?.addEventListener("click", (ev) => {
  if (ev.target === stopTurnDialog) closeStopTurnDialog();
});

function closeNewConversationDialog() {
  if (newConversationDialog?.open) newConversationDialog.close();
  if (newConversationError) newConversationError.hidden = true;
}

newConversationBtn?.addEventListener("click", () => {
  if (roomBusy) return;
  if (newConversationError) newConversationError.hidden = true;
  newConversationConfirm.disabled = false;
  newConversationCancel.disabled = false;
  if (newConversationDialog && !newConversationDialog.open) newConversationDialog.showModal();
});

newConversationCancel?.addEventListener("click", () => closeNewConversationDialog());

newConversationDialog?.addEventListener("click", (ev) => {
  if (ev.target === newConversationDialog) closeNewConversationDialog();
});

newConversationConfirm?.addEventListener("click", async () => {
  newConversationConfirm.disabled = true;
  newConversationCancel.disabled = true;
  if (newConversationError) newConversationError.hidden = true;
  try {
    const res = await fetch(`/api/agent/reset?${roomQuery()}`, { method: "POST" });
    if (res.status === 401) {
      location.href = "/";
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t("reset.failed"));
    closeNewConversationDialog();
  } catch (err) {
    if (newConversationError) {
      newConversationError.hidden = false;
      newConversationError.textContent = err instanceof Error ? err.message : t("reset.failed");
    }
    newConversationConfirm.disabled = false;
    newConversationCancel.disabled = false;
  }
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  // cursorWorking is only a hint: let the submit through so the server can
  // re-inspect the window (it 409s if still busy, clears the flag if idle).
  if (roomBusy) {
    console.warn(`[ui] submit blocked: roomBusy=${roomBusy} cursorWorking=${cursorWorking}`);
    return;
  }

  const text = textEl.value.trim();
  const files = pendingFiles.slice();
  if (!text && files.length === 0) return;

  sendBtn.disabled = true;
  pinToBottom = true;
  textEl.value = "";
  pendingFiles = [];
  renderChips();
  void publishDraft("");
  startTurnClock(Date.now());

  try {
    await sendMessage(text, files);
  } catch (err) {
    console.warn("[ui] submit fail", err);
    appendSystem(err instanceof Error ? err.message : t("ui.sendFailed"));
  } finally {
    try {
      const res = await fetch(`/api/me?${roomQuery()}`);
      const data = await res.json();
      if (data.authenticated) {
        setBusy(data.busy, data.busyBy, "post-submit-/api/me");
      } else {
        setBusy(false, null, "post-submit-unauth");
      }
    } catch {
      setBusy(roomBusy, null, "post-submit-fallback");
    }
    textEl.focus();
  }
});

await ensureAuth();
updateLiveControls();
connectEvents();
connectStatus();
window.addEventListener("beforeunload", () => {
  if (rtc.isInLive()) {
    void fetch("/api/rtc/leave", { method: "POST", keepalive: true, credentials: "same-origin" });
  }
});
