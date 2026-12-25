// Drives one real daemon turn through runDaemonChatTurn (e2e resume test).
// env: DAEMON_SOCKET, DAEMON_CLIENT_MODULE, BRIDGE_DATA_DIR, ROOM, FOLDER, PROMPT
process.env.BRIDGE_PASSWORD ||= "e2e";
process.env.BRIDGE_SESSION_SECRET ||= "e2e-secret";

const { runDaemonChatTurn } = await import("../../src/daemon-agent.ts");
const started = Date.now();
const events: string[] = [];
let text = "";
const r = await runDaemonChatTurn({
  prompt: process.env.PROMPT || "Rode `ls` e depois `date`, e responda em uma linha o que viu.",
  roomId: process.env.ROOM || "e2e",
  folder: process.env.FOLDER || "/tmp",
  handlers: {
    onText: (c: string) => {
      text += c;
    },
    onStatus: (s: string) => events.push(`status ${s}`),
    onActivity: (l: string[]) => l.length && /retomando|trocando/.test(l[0]) && events.push(`activity ${l[0]}`),
    onConnection: (e: { phase: string; attempt: number; reason?: string }) =>
      events.push(`conn ${e.phase} #${e.attempt} ${e.reason ?? ""}`),
    onToolEvent: (e: { name: string; status: string }) => e.status !== "running" && events.push(`tool ${e.name} ${e.status}`),
    onRunInfo: () => undefined,
    onConsoleChunk: () => undefined,
  } as never,
});
console.log(JSON.stringify({ ms: Date.now() - started, status: r.status, model: (r as { model?: string }).model, modelsUsed: (r as { modelsUsed?: string[] }).modelsUsed, resumeAttempts: r.resumeAttempts, runIds: r.runIds, error: r.errorMessage, events, text: text.slice(-400) }, null, 2));
process.exit(0);
