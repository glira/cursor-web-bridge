#!/usr/bin/env node
// Build a client-only module from the agent-host daemon bundle.
// It reuses the bundle's own protobuf classes and Connect runtime, so the
// wire format always matches the daemon (same build). The daemon entry
// (runDaemonProcess) is replaced by exports; nothing listens or runs.
//
// usage: node make-daemon-client.mjs <daemon.cjs> <out.cjs>
import { readFileSync, writeFileSync } from "node:fs";

const [src, out] = process.argv.slice(2);
if (!src || !out) {
  console.error("usage: make-daemon-client.mjs <daemon.cjs> <out.cjs>");
  process.exit(2);
}
let s = readFileSync(src, "utf8");

const ENTRY = "runDaemonProcess(process.argv.slice(2)).then(exitCode=>{exitCode!==0&&process.exit(exitCode)});";
if (s.split(ENTRY).length !== 2) throw new Error("entry anchor not found exactly once");

// The bundle starts with a shebang and a few top-level side effects (env file,
// TLS key exchange, stderr banner). They are harmless for a client, except the
// banner: drop the "entered at" write so importing stays quiet.
const BANNER = 'process.stderr.write(`agent-host-daemon entered at ${enteredAtMs.toFixed(1)}ms\n`);';
s = s.replace(BANNER, "");

const EXPORTS = [
  "init_agent_host_connect();",
  "init_agent_host_pb();",
  "init_connect_transport();",
  "init_http2_session_manager();",
  "module.exports={",
  "  AgentHostService,",
  "  createConnectTransport,",
  "  Http2SessionManager,",
  "  createClient,",
  "  proto3,",
  "  pb:{",
  "    CreateAgentHostSessionRequest,",
  "    SendAgentHostMessageRequest,",
  "    AttachAgentHostSessionRequest,",
  "    InterruptAgentHostTurnRequest,",
  "    ListAgentHostModelsRequest,",
  "    DeleteAgentHostSessionRequest,",
  "    GetAgentHostDaemonInfoRequest,",
  "    WatchAgentHostTurnsRequest",
  "  }",
  "};",
].join("\n");
s = s.replace(ENTRY, EXPORTS);
writeFileSync(out, s);
console.log(`wrote ${out} (${s.length} bytes)`);
