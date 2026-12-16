export type DecisionKind = "approval" | "question";

export type DecisionOption = {
  id: string;
  label: string;
};

export type PendingDecision = {
  kind: DecisionKind;
  prompt: string;
  options: DecisionOption[];
};

export type ConsoleChunk = {
  kind: string;
  text: string;
};

/** One real tool invocation from the agent (SDK tool_call event). */
export type ToolEventInfo = {
  name: string;
  status: string;
  callId?: string;
  args?: unknown;
  result?: unknown;
  at: number;
};

/** SDK run lifecycle markers driven by real events (never timers). */
export type RunInfo = {
  agentId?: string;
  runId?: string;
  phase: "recebida" | "em_execucao" | "finalizando";
};

/** Minimal recorder surface the CDP bridge/SDK driver need (no import cycle). */
export type ConsoleRecorderLike = {
  append: (kind: string, text: string) => void;
  noteGap?: (start: number, end: number, kind: string) => void;
  /** Returns new terminal output as chunks (caller records/forwards them). */
  pollTerminals?: () => ConsoleChunk[];
  /** Copies the agent transcript if one changed during the turn. */
  captureTranscript?: () => string | null;
  /** Assistant text blocks of this turn read back from the agent transcript. */
  assistantTextFromTranscript?: (promptHint?: string) => string | null;
};

export type StreamHandlers = {
  onText: (chunk: string) => void;
  onStatus: (message: string) => void;
  /** Agent execution UI lines (Exploring…, tools, Planning…). */
  onActivity?: (lines: string[]) => void;
  /** Replace the entire streaming assistant message (new bubble replaced ack). */
  onReplace?: (fullText: string) => void;
  /** Cursor Allow / Ask questions card in the IDE (CDP). null when it disappears. */
  onDecision?: (decision: PendingDecision | null) => void;
  /** Raw console output (DOM tool cards, SDK events, gaps). Recorded by the server. */
  onConsoleChunk?: (chunk: ConsoleChunk) => void;
  /** Real tool invocation (SDK). Server classifies files/steps from it. */
  onToolEvent?: (evt: ToolEventInfo) => void;
  /** SDK run lifecycle: received / first stream event / waiting final result. */
  onRunInfo?: (info: RunInfo) => void;
  onConsoleGap?: (start: number, end: number, kind: string) => void;
  /** Per-turn console recorder (CDP polls terminals/DOM through it). */
  consoleRecorder?: ConsoleRecorderLike;
};
