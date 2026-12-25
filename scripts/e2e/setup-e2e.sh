#!/usr/bin/env bash
# e2e resume test env on bridge2 (isolated from production): runs as bridge.
set -euo pipefail
E=/tmp/e2e
PI=/home/bridge/pi-daemon
mkdir -p "$E/state" "$E/agents" "$E/data" "$E/room"
cd "$E"
# Worktree-free copy of the new bridge sources (uses the prod node_modules).
rm -rf "$E/bridge" && mkdir -p "$E/bridge"
git -C /home/bridge/cursor-web-bridge archive origin/fix/console-canonical-answer | tar -x -C "$E/bridge"
ln -sfn /home/bridge/cursor-web-bridge/node_modules "$E/bridge/node_modules"
# Patched daemon (retry on) next to the prod node_modules it needs.
cp /tmp/daemon-retry.cjs "$PI/bin/daemon-e2e.cjs"
# TOML pointing at the fault proxy.
sed 's#https://cliproxy.agenteconecta.store/v1#http://127.0.0.1:18080/v1#' "$PI/private-inference.toml" > "$E/pi.toml"
echo pass > /tmp/fault-proxy.mode
pkill -u bridge -f "fault-proxy.mjs" 2>/dev/null || true
pkill -u bridge -f "daemon-e2e.cjs" 2>/dev/null || true
sleep 1
nohup node "$E/bridge/scripts/e2e/fault-proxy.mjs" > "$E/proxy.log" 2>&1 < /dev/null &
set -a; . "$PI/.env"; set +a
export CURSOR_PRIVATE_INFERENCE_CONFIG="$E/pi.toml"
export CURSOR_AGENT_HOST_RIPGREP_PATH=/home/bridge/cursor-web-bridge/node_modules/@cursor/sdk-linux-x64/bin/rg
export HOME=/home/bridge
rm -f "$E/daemon.sock"
nohup node "$PI/bin/daemon-e2e.cjs" --local-loop --socket "$E/daemon.sock" \
  --blobs-dir "$E/state" --agents-dir "$E/agents" --no-surface-owns-background-wakeups \
  --model-id deepseek-flash \
  --sandbox-helper /home/bridge/cursor-web-bridge/node_modules/@cursor/sdk-linux-x64/bin/cursorsandbox \
  > "$E/daemon.log" 2>&1 < /dev/null &
for i in $(seq 1 30); do [ -S "$E/daemon.sock" ] && break; sleep 1; done
ls -la "$E/daemon.sock"
echo setup-ok
