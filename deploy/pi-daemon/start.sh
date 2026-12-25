#!/usr/bin/env bash
# Start the PI daemon for the Fase 0 spike (runs as bridge, logs to file).
set -u
cd /home/bridge/pi-daemon
set -a; . /home/bridge/pi-daemon/.env; set +a
export CURSOR_PRIVATE_INFERENCE_CONFIG=/home/bridge/pi-daemon/private-inference.toml
export CURSOR_AGENT_HOST_RIPGREP_PATH=/home/bridge/cursor-web-bridge/node_modules/@cursor/sdk-linux-x64/bin/rg
export HOME=/home/bridge
pkill -u bridge -f "pi-daemon/bin/daemon.cjs" 2>/dev/null; sleep 1
rm -f /home/bridge/pi-daemon/daemon.sock
nohup node /home/bridge/pi-daemon/bin/daemon.cjs \
  --local-loop \
  --socket /home/bridge/pi-daemon/daemon.sock \
  --blobs-dir /home/bridge/pi-daemon/state \
  --agents-dir /home/bridge/pi-daemon/agents \
  --no-surface-owns-background-wakeups \
  --model-id deepseek-flash \
  --sandbox-helper /home/bridge/cursor-web-bridge/node_modules/@cursor/sdk-linux-x64/bin/cursorsandbox \
  > /home/bridge/pi-daemon/daemon.log 2>&1 < /dev/null &
echo "pid=$!"
