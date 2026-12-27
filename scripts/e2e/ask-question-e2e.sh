#!/usr/bin/env bash
# e2e of the AskQuestion card on an isolated daemon (own socket/state). Run as bridge on bridge2.
set -u
E=/tmp/e2e-ask
PI=/home/bridge/pi-daemon
B=/home/bridge/cursor-web-bridge
cleanup() { pkill -u bridge -f "$E/daemon.sock" 2>/dev/null || true; sleep 1; rm -rf "$E"; }
trap cleanup EXIT
rm -rf "$E" && mkdir -p "$E/state" "$E/agents" "$E/data" "$E/room" "$E/bridge"
git -C "$B" archive "${REF:-origin/fix/console-canonical-answer}" | tar -x -C "$E/bridge"
ln -sfn "$B/node_modules" "$E/bridge/node_modules"
[ -n "${OVERLAY:-}" ] && tar -xzf "$OVERLAY" -C "$E/bridge"
cp "$PI/private-inference.toml" "$E/pi.toml"
set -a; . "$PI/.env"; set +a
export CURSOR_PRIVATE_INFERENCE_CONFIG="$E/pi.toml"
export CURSOR_AGENT_HOST_RIPGREP_PATH="$B/node_modules/@cursor/sdk-linux-x64/bin/rg"
export HOME=/home/bridge
nohup node "$PI/bin/daemon.cjs" --local-loop --socket "$E/daemon.sock" \
  --blobs-dir "$E/state" --agents-dir "$E/agents" --no-surface-owns-background-wakeups \
  --model-id deepseek-flash --sandbox-helper "$B/node_modules/@cursor/sdk-linux-x64/bin/cursorsandbox" \
  > "$E/daemon.log" 2>&1 < /dev/null &
for i in $(seq 1 40); do [ -S "$E/daemon.sock" ] && break; sleep 1; done
cd "$E/bridge"
for MODE in answer skip; do
  echo "### MODE=$MODE"
  MODE=$MODE DAEMON_SOCKET="$E/daemon.sock" DAEMON_CLIENT_MODULE="$PI/bin/daemon-client.cjs" \
  BRIDGE_DATA_DIR="$E/data" FOLDER="$E/room" \
  timeout 400 npx tsx scripts/e2e/ask-question-e2e.ts 2>&1 | grep -vE '^\[(rules|room|daemon|interactions)\]' | tail -30
done
