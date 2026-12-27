// e2e: the agent calls AskQuestion mid-turn; the bridge shows it as a room
// decision, answers it through the daemon and the turn finishes.
// env: DAEMON_SOCKET, DAEMON_CLIENT_MODULE, BRIDGE_DATA_DIR, FOLDER, MODE=answer|skip
process.env.BRIDGE_PASSWORD ||= "e2e";
process.env.BRIDGE_SESSION_SECRET ||= "e2e-secret";
process.env.BRIDGE_BACKEND = "daemon";

const { runDaemonChatTurn } = await import("../../src/daemon-agent.ts");
const { respondToDecision, validateAnswers, summarizeChoice } = await import("../../src/daemon-interactions.ts");
const room = await import("../../src/room.ts");

const MODE = process.env.MODE || "answer";
const ROOM = `ask-${MODE}`;
const started = Date.now();
let text = "";
let decisionSeen: ReturnType<typeof room.getPendingDecision> = null;
const log: string[] = [];

const turn = runDaemonChatTurn({
  prompt:
    "Use OBRIGATORIAMENTE a ferramenta AskQuestion (uma pergunta, id 'cor', com as opções 'azul' = Azul e 'verde' = Verde) " +
    "para perguntar ao usuário qual cor ele prefere. Depois de receber a resposta, responda numa linha: 'Cor escolhida: <opção>'. " +
    "Se a pergunta for pulada, responda 'Pergunta pulada'.",
  roomId: ROOM,
  folder: process.env.FOLDER || "/tmp",
  handlers: {
    onText: (c: string) => {
      text += c;
    },
    onStatus: () => undefined,
    onActivity: () => undefined,
    onConnection: (e: { phase: string }) => log.push(`conn ${e.phase}`),
    onRunInfo: () => undefined,
    onConsoleChunk: () => undefined,
    onToolEvent: () => undefined,
  } as never,
});

// Wait for the card (up to 120s), like the browser would via SSE.
for (let i = 0; i < 240 && !decisionSeen; i += 1) {
  decisionSeen = room.getPendingDecision(ROOM);
  if (!decisionSeen) await new Promise((r) => setTimeout(r, 500));
}
if (!decisionSeen) {
  console.log(JSON.stringify({ ok: false, error: "card nunca apareceu", ms: Date.now() - started, text }));
  process.exit(1);
}
log.push(`card ${decisionSeen.interactionId} q=${decisionSeen.questions?.map((q) => q.id).join(",")}`);
const shownMs = Date.now() - started;

let summary = "";
if (MODE === "skip") {
  await respondToDecision(ROOM, decisionSeen, { skip: true });
} else {
  const q = decisionSeen.questions![0]!;
  const pick = q.options.find((o) => /verde/i.test(o.label) || o.id === "verde") ?? q.options[1] ?? q.options[0]!;
  const checked = validateAnswers(decisionSeen, [{ questionId: q.id, optionIds: [pick.id] }]);
  if (!checked.ok) throw new Error("validação falhou");
  summary = summarizeChoice(decisionSeen, checked.answers);
  await respondToDecision(ROOM, decisionSeen, { answers: checked.answers });
}
room.clearPendingDecision(ROOM, { by: "e2e", optionId: MODE === "skip" ? "skip" : summary });

const r = await turn;
console.log(
  JSON.stringify(
    { ok: r.status === "finished", mode: MODE, status: r.status, shownMs, ms: Date.now() - started, summary, error: r.errorMessage, log, text: text.slice(-300) },
    null,
    2,
  ),
);
process.exit(r.status === "finished" ? 0 : 1);
