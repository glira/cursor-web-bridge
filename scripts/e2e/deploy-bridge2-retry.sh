#!/usr/bin/env bash
# Deploy the daemon resilience change on bridge2 once every room is idle.
# Run as root via systemd-run (survives SSH drops). Logs to /root/deploy-retry.log.
set -u
LOG=/root/deploy-retry.log
exec >>"$LOG" 2>&1
B=/home/bridge/cursor-web-bridge
PI=/home/bridge/pi-daemon
PORT=$(sed -n 's/^PORT=//p' "$B/.env" | head -1); PORT=${PORT:-8787}
echo "[$(date -Is)] waiting for idle rooms"
for i in $(seq 1 720); do
  busy=$(curl -s --max-time 5 http://127.0.0.1:$PORT/api/health | python3 -c 'import sys,json
try:
  d=json.load(sys.stdin)
except Exception:
  print("err"); sys.exit()
rooms=d.get("rooms") or []
print(sum(1 for r in rooms if r.get("busy")) if isinstance(rooms,list) else (1 if d.get("busy") else 0))')
  [ "$busy" = "0" ] && break
  sleep 10
done
echo "[$(date -Is)] idle (busy=$busy), deploying"
sudo -u bridge git -C "$B" fetch -q origin || { echo "fetch failed"; exit 1; }
sudo -u bridge git -C "$B" checkout -q --detach origin/fix/console-canonical-answer || { echo "checkout failed"; exit 1; }
sudo -u bridge git -C "$B" log --oneline -1
TS=$(date +%Y%m%d%H%M%S)
sudo -u bridge cp "$PI/bin/daemon.cjs" "$PI/backups/pre-retry-deploy-$TS.cjs"
sudo -u bridge python3 "$B/deploy/pi-daemon/build-patch.py" "$PI/bin/daemon.cjs" /tmp/daemon-new.cjs || exit 1
node --check /tmp/daemon-new.cjs || { echo "node --check failed"; exit 1; }
install -o bridge -g bridge -m 644 /tmp/daemon-new.cjs "$PI/bin/daemon.cjs" && rm -f /tmp/daemon-new.cjs
grep -c "CD2-PI-RETRY" "$PI/bin/daemon.cjs"
# Model catalog (routes + output caps) from the repo, with backup.
if ! cmp -s "$B/deploy/pi-daemon/private-inference.example.toml" "$PI/private-inference.toml"; then
  sudo -u bridge cp "$PI/private-inference.toml" "$PI/backups/private-inference-$TS.toml"
  install -o bridge -g bridge -m 644 "$B/deploy/pi-daemon/private-inference.example.toml" "$PI/private-inference.toml"
  echo "catalog updated: $(grep -E '^model = ' "$PI/private-inference.toml" | tr '\n' ' ')"
fi
systemctl restart pi-daemon && sleep 5
systemctl restart cursor-web-bridge && sleep 8
systemctl is-active pi-daemon cursor-web-bridge
curl -s --max-time 10 http://127.0.0.1:$PORT/api/health | head -c 600; echo
echo "[$(date -Is)] done"
