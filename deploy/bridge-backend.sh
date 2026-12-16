#!/usr/bin/env bash
# bridge-backend <main|v2a> <sdk|cdp|status> [--force]
#
# Switches a bridge instance between the Cursor SDK backend and the CDP
# (IDE window) backend by editing BRIDGE_BACKEND in the instance env file
# and restarting only that bridge unit.
#
# Safety rules (learned the hard way):
# - A switch NEVER interrupts work in progress. Unless --force is passed,
#   it waits (up to BRIDGE_WAIT_IDLE_MAX_SEC, default 3h) until every room
#   is truly idle: bridge not busy, Cursor window idle, and no agent file
#   activity in the last 5 minutes (all reported per room by /api/health).
# - sdk: the instance's cursor-headless unit is stopped+disabled only
#   AFTER the bridge is healthy on the SDK.
# - cdp: the headless unit is enabled+started and its CDP endpoint must
#   answer before the bridge is switched back.
# - If the new backend does not come up healthy, the previous env is
#   restored and the bridge restarted (rollback).
#
# Root only. There is intentionally no web UI/API for this.
set -u

LOG_FILE="/var/log/bridge-backend.log"
ALLOW_FORCE=0
WAIT_MAX_SEC="${BRIDGE_WAIT_IDLE_MAX_SEC:-10800}"

die() {
  echo "bridge-backend: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || die "must run as root"

INSTANCE="${1:-}"
ACTION="${2:-}"
[ "${3:-}" = "--force" ] && ALLOW_FORCE=1
[ "${4:-}" = "--force" ] && ALLOW_FORCE=1

case "$INSTANCE" in
  main)
    UNIT="cursor-web-bridge.service"
    HEADLESS_UNIT="cursor-headless.service"
    PORT="8788"
    CDP_PORT="9223"
    ENV_FILE="/home/bridge/cursor-web-bridge/.env"
    ;;
  v2a)
    UNIT="cursor-web-bridge-v2a.service"
    HEADLESS_UNIT="cursor-headless-v2a.service"
    PORT="8790"
    CDP_PORT="9224"
    ENV_FILE="/home/bridge/config/v2a.env"
    ;;
  *)
    die "usage: bridge-backend <main|v2a> <sdk|cdp|status> [--force]"
    ;;
esac

case "$ACTION" in
  sdk|cdp|status) ;;
  *) die "usage: bridge-backend <main|v2a> <sdk|cdp|status> [--force]" ;;
esac

[ -f "$ENV_FILE" ] || die "env file not found: $ENV_FILE"

health_json() {
  curl -s --max-time 10 "http://127.0.0.1:${PORT}/api/health" || true
}

json_field() {
  # $1 = json, $2 = python expression over variable d
  printf '%s' "$1" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    print('')
    sys.exit(0)
print($2)
" 2>/dev/null || echo ""
}

current_from_env() {
  local v
  v=$(grep -E '^BRIDGE_BACKEND=' "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d ' \r' | tr '[:upper:]' '[:lower:]')
  [ -n "$v" ] || v="cdp"
  printf '%s' "$v"
}

has_api_key() {
  grep -E '^CURSOR_API_KEY=.+' "$ENV_FILE" >/dev/null 2>&1
}

show_status() {
  local from_env health backend model ok busy cursor_state files_recent headless enabled
  from_env=$(current_from_env)
  health=$(health_json)
  backend=$(json_field "$health" "d.get('backend','')")
  model=$(json_field "$health" "d.get('model') or '-'")
  ok=$(json_field "$health" "d.get('ok')")
  busy=$(json_field "$health" "','.join(r.get('id','?') for r in d.get('rooms',[]) if r.get('busy'))")
  cursor_state=$(json_field "$health" "','.join(r.get('id','?')+':'+str((r.get('cursor') or {}).get('state','-')) for r in d.get('rooms',[]) if r.get('cursor'))")
  files_recent=$(json_field "$health" "','.join(r.get('id','?') for r in d.get('rooms',[]) if r.get('filesRecent'))")
  headless=$(systemctl is-active "$HEADLESS_UNIT" 2>/dev/null || echo inactive)
  enabled=$(systemctl is-enabled "$HEADLESS_UNIT" 2>/dev/null || echo disabled)
  echo "instance=$INSTANCE unit=$UNIT port=$PORT"
  echo "env BRIDGE_BACKEND=$from_env"
  echo "live backend=${backend:-?} model=$model ok=${ok:-?}"
  echo "busy rooms=${busy:-none}"
  echo "cursor windows=${cursor_state:-n/a} filesRecent=${files_recent:-none}"
  echo "headless $HEADLESS_UNIT active=$headless enabled=$enabled"
}

# Prints "idle" when every room is truly idle, else why not (diagnostics).
idle_reason() {
  printf '%s' "$1" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin)
except Exception:
    print('health-unreachable'); sys.exit(0)
reasons=[]
for r in d.get('rooms',[]) or []:
    if r.get('busy'): reasons.append(r.get('id','?')+':bridge-busy')
    cur=(r.get('cursor') or {}).get('state')
    if cur is not None and cur!='idle': reasons.append(r.get('id','?')+':cursor-'+str(cur))
    if r.get('filesRecent'): reasons.append(r.get('id','?')+':files-recent')
print('idle' if not reasons else ','.join(reasons))
" 2>/dev/null || echo "health-unreachable"
}

wait_idle() {
  local elapsed=0 reason unreachable=0
  while :; do
    reason=$(idle_reason "$(health_json)")
    if [ "$reason" = "idle" ]; then
      echo "instance=$INSTANCE idle (busy/cursor/files all clear)"
      return 0
    fi
    if [ "$reason" = "health-unreachable" ]; then
      unreachable=$((unreachable + 1))
      if [ "$unreachable" -ge 3 ]; then
        die "bridge health unreachable 3x; fix the bridge before switching"
      fi
    else
      unreachable=0
    fi
    if [ "$elapsed" -ge "$WAIT_MAX_SEC" ]; then
      die "not idle after ${WAIT_MAX_SEC}s (${reason}); refusing to interrupt work in progress. Re-run later or pass --force."
    fi
    echo "instance=$INSTANCE waiting for idle: $reason (elapsed ${elapsed}s, max ${WAIT_MAX_SEC}s)"
    sleep 60
    elapsed=$((elapsed + 60))
  done
}

wait_healthy() {
  # $1 = expected backend; returns 0 when health ok and backend matches.
  local want="$1" tries=0 health backend ok
  while [ "$tries" -lt 25 ]; do
    sleep 2
    health=$(health_json)
    ok=$(json_field "$health" "d.get('ok')")
    backend=$(json_field "$health" "d.get('backend','')")
    if [ "$ok" = "True" ] && [ "$backend" = "$want" ]; then
      return 0
    fi
    tries=$((tries + 1))
  done
  return 1
}

wait_cdp() {
  local tries=0
  while [ "$tries" -lt 60 ]; do
    if curl -s --max-time 3 "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
    tries=$((tries + 1))
  done
  return 1
}

log_switch() {
  # $1 = from, $2 = to, $3 = result
  printf '%s user=%s instance=%s from=%s to=%s result=%s\n' \
    "$(date -Is)" "$(id -un)" "$INSTANCE" "$1" "$2" "$3" >> "$LOG_FILE" 2>/dev/null || true
}

set_backend_in_env() {
  # $1 = backend value; edits via temp file preserving owner/mode.
  local value="$1" owner tmp
  owner=$(stat -c %U "$ENV_FILE")
  tmp=$(mktemp)
  cp "$ENV_FILE" "$tmp"
  if grep -qE '^BRIDGE_BACKEND=' "$tmp"; then
    sed -i -E "s|^BRIDGE_BACKEND=.*|BRIDGE_BACKEND=${value}|" "$tmp"
  else
    printf '\nBRIDGE_BACKEND=%s\n' "$value" >> "$tmp"
  fi
  install -o "$owner" -m 600 "$tmp" "$ENV_FILE"
  rm -f "$tmp"
}

stop_headless() {
  systemctl stop "$HEADLESS_UNIT" 2>/dev/null || true
  systemctl disable "$HEADLESS_UNIT" 2>/dev/null || true
  echo "headless $HEADLESS_UNIT stopped+disabled"
}

start_headless() {
  systemctl enable "$HEADLESS_UNIT" 2>/dev/null || true
  systemctl start "$HEADLESS_UNIT" 2>/dev/null || true
  echo "headless $HEADLESS_UNIT enabled+started; waiting for CDP :$CDP_PORT"
  if wait_cdp; then
    echo "headless CDP :$CDP_PORT answering"
  else
    die "headless CDP :$CDP_PORT did not answer in 120s; not switching backend"
  fi
}

if [ "$ACTION" = "status" ]; then
  show_status
  exit 0
fi

FROM=$(current_from_env)
TO="$ACTION"

if [ "$FROM" = "$TO" ]; then
  echo "instance=$INSTANCE already on backend=$TO (env)"
  show_status
  exit 0
fi

if [ "$TO" = "sdk" ] && ! has_api_key; then
  die "refusing sdk: CURSOR_API_KEY is not set in $ENV_FILE (set it first, never via chat)"
fi

if [ "$ALLOW_FORCE" -eq 1 ]; then
  echo "WARNING: --force given; skipping idle wait (work in progress may be interrupted)" >&2
else
  wait_idle
fi

if [ "$TO" = "cdp" ]; then
  start_headless
fi

BACKUP="${ENV_FILE}.bak.$(date +%Y%m%d%H%M%S)"
cp "$ENV_FILE" "$BACKUP"
echo "instance=$INSTANCE switch $FROM -> $TO (backup: $BACKUP)"

set_backend_in_env "$TO"
systemctl restart "$UNIT"

if wait_healthy "$TO"; then
  if [ "$TO" = "sdk" ]; then
    stop_headless
  fi
  log_switch "$FROM" "$TO" ok
  echo "instance=$INSTANCE now on backend=$TO"
  show_status
  exit 0
fi

echo "bridge-backend: backend=$TO did not become healthy; rolling back to $FROM" >&2
cp "$BACKUP" "$ENV_FILE"
systemctl restart "$UNIT"
if wait_healthy "$FROM"; then
  if [ "$FROM" = "sdk" ]; then
    stop_headless
  fi
  log_switch "$FROM" "$TO" rolled-back
  die "rolled back to backend=$FROM (see journal: journalctl -u $UNIT -n 30)"
fi
log_switch "$FROM" "$TO" rollback-failed
die "rollback also failed; restore manually from $BACKUP and check: journalctl -u $UNIT -n 50"
