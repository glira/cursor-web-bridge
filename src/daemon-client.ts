import { createRequire } from "node:module";
import { connect } from "node:net";
import { config } from "./config.js";

/**
 * Connect RPC client for the agent-host daemon (BRIDGE_BACKEND=daemon).
 *
 * The daemon does not publish its .proto files. Instead of re-declaring the
 * schema, we load a client module generated from the daemon's own bundle by
 * scripts/make-daemon-client.mjs (same build, so the wire format always
 * matches). Only the RPCs the bridge uses are typed here, loosely.
 */

/** Minimal surface of the generated client module. */
type DaemonClientModule = {
  AgentHostService: unknown;
  createConnectTransport: (options: Record<string, unknown>) => unknown;
  createClient: (service: unknown, transport: unknown) => AgentHostClient;
  Http2SessionManager: new (
    url: string,
    ping: unknown,
    options: Record<string, unknown>,
  ) => unknown;
};

/** The daemon RPCs used by the bridge (messages accept plain-object init). */
export type AgentHostClient = {
  getDaemonInfo: (req: Record<string, unknown>) => Promise<{ localLoopEnabled: boolean; apiSchemaRevision: string }>;
  createSession: (req: Record<string, unknown>) => Promise<unknown>;
  deleteSession: (req: Record<string, unknown>) => Promise<unknown>;
  hasSession: (req: Record<string, unknown>) => Promise<{ exists?: boolean; present?: boolean } & Record<string, unknown>>;
  pushAgentHostSessionPermissions: (req: Record<string, unknown>) => Promise<unknown>;
  sendMessage: (req: Record<string, unknown>) => Promise<{ turnId: string }>;
  interruptTurn: (req: Record<string, unknown>) => Promise<unknown>;
  /** Streams the session's pending interactions (AskQuestion etc.): snapshot, then full state updates. */
  watchSessionInteractions: (
    req: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => AsyncIterable<unknown>;
  respondToInteraction: (req: Record<string, unknown>) => Promise<{ status?: number } & Record<string, unknown>>;
  cancelQueuedTurn: (req: Record<string, unknown>) => Promise<unknown>;
  listQueuedTurns: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
  attachSession: (
    req: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => AsyncIterable<DaemonSessionEvent>;
};

/** Loose view of agent.v1.AgentHostSessionEvent (only fields we read). */
export type DaemonSessionEvent = {
  eventId?: bigint;
  event: { case: string | undefined; value?: unknown };
};

/** API schema revision this bridge was written against (daemon handshake). */
export const DAEMON_API_SCHEMA_REVISION = "1";

const requireCjs = createRequire(import.meta.url);
let cachedModule: DaemonClientModule | null = null;
let cachedClient: AgentHostClient | null = null;

function loadModule(): DaemonClientModule {
  if (cachedModule) return cachedModule;
  // The generated module evaluates the daemon bundle's top-level code once.
  cachedModule = requireCjs(config.daemonClientModule) as DaemonClientModule;
  return cachedModule;
}

/** One shared HTTP/2 session over the daemon's unix socket. */
export function daemonClient(): AgentHostClient {
  if (cachedClient) return cachedClient;
  const m = loadModule();
  const socket = config.daemonSocket;
  const sessionManager = new m.Http2SessionManager("http://localhost", undefined, {
    createConnection: () => connect(socket),
  });
  const transport = m.createConnectTransport({
    httpVersion: "2",
    baseUrl: "http://localhost",
    sessionManager,
  });
  cachedClient = m.createClient(m.AgentHostService, transport);
  return cachedClient;
}

/** Boot / health check: the daemon answers and runs the private-inference local loop. */
export async function checkDaemon(): Promise<{ ok: boolean; localLoopEnabled: boolean; error?: string }> {
  try {
    const info = await daemonClient().getDaemonInfo({
      expectedApiSchemaRevision: DAEMON_API_SCHEMA_REVISION,
      desiredLocalLoopEnabled: true,
    });
    return { ok: info.localLoopEnabled === true, localLoopEnabled: info.localLoopEnabled === true };
  } catch (err) {
    return { ok: false, localLoopEnabled: false, error: err instanceof Error ? err.message : String(err) };
  }
}
