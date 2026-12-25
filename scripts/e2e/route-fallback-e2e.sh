#!/usr/bin/env bash
# e2e: route fallback on output cap, isolated daemon on its own socket (bridge2).
# Run as bridge. Cleans up on exit.
set -u
E=/tmp/e2e-route
PI=/home/bridge/pi-daemon
B=/home/bridge/cursor-web-bridge
cleanup() {
  pkill -u bridge -f "$E/daemon.sock" 2>/dev/null || true
  sleep 1
  rm -rf "$E"
}
trap cleanup EXIT
rm -rf "$E" && mkdir -p "$E/state" "$E/agents" "$E/data" "$E/room" "$E/bridge"
git -C "$B" archive origin/fix/console-canonical-answer | tar -x -C "$E/bridge"
ln -sfn "$B/node_modules" "$E/bridge/node_modules"
# Primary route capped at 50 output tokens: a reasoning model cannot answer within it.
cat > "$E/pi.toml" <<'TOML'
[model_providers.cliproxy]
base_url = "https://cliproxy.agenteconecta.store/v1"
api_backend = "chat_completions"
env_key = "CLIPROXY_API_KEY"

[models]
default = "tiny"

[model.tiny]
model_provider = "cliproxy"
name = "Tiny cap (test)"
model = "cc2/deepseek-flash"
context_window = 1048576
max_completion_tokens = 50
vision = false

[model.deepseek-flash]
model_provider = "cliproxy"
name = "DeepSeek Flash (cliproxy cc2)"
model = "cc2/deepseek-flash"
context_window = 1048576
max_completion_tokens = 32000
vision = false
TOML
set -a; . "$PI/.env"; set +a
export CURSOR_PRIVATE_INFERENCE_CONFIG="$E/pi.toml"
export CURSOR_AGENT_HOST_RIPGREP_PATH="$B/node_modules/@cursor/sdk-linux-x64/bin/rg"
export HOME=/home/bridge
nohup node "$PI/bin/daemon.cjs" --local-loop --socket "$E/daemon.sock" \
  --blobs-dir "$E/state" --agents-dir "$E/agents" --no-surface-owns-background-wakeups \
  --model-id tiny --sandbox-helper "$B/node_modules/@cursor/sdk-linux-x64/bin/cursorsandbox" \
  > "$E/daemon.log" 2>&1 < /dev/null &
for i in $(seq 1 40); do [ -S "$E/daemon.sock" ] && break; sleep 1; done
cd "$E/bridge"
DAEMON_MODEL=tiny DAEMON_MODEL_FALLBACKS=deepseek-flash \
DAEMON_SOCKET="$E/daemon.sock" DAEMON_CLIENT_MODULE="$PI/bin/daemon-client.cjs" \
BRIDGE_DATA_DIR="$E/data" ROOM=route FOLDER="$E/room" \
PROMPT="Pense com cuidado antes de responder: quantos números primos existem entre 1 e 600? Confira cada dezena mentalmente e responda só com o número." \
timeout 400 npx tsx scripts/e2e/run-turn.ts 2>&1 | grep -v '^\[rules\]' | tail -30
echo "### daemon cut-off lines"
grep -oE "cut off at the output limit[^\"]{0,120}|stopped the response at [0-9]+ output tokens" "$E/daemon.log" | head -4
