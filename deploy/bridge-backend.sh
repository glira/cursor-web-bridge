#!/usr/bin/env bash
# bridge-backend <main|v2a> <sdk|cdp|status> [--force]
#
# Switches a bridge instance between the Cursor SDK backend and the CDP
# (IDE window) backend by editing BRIDGE_BACKEND in the instance env file
# and restarting only that bridge unit. Rollback: if the new backend does
# not come up healthy, the previous env is restored and the unit restarted.
#
# Root only. There is intentionally no web UI/API for this.
set -u

LOG_FILE="/var/log/bridge-backend.log"
ALLOW_FORCE=0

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
    PORT="8788"
    ENV_FILE="/home/bridge/cursor-web-bridge/.env"
    ;;
  v2a)
    UNIT="cursor-web-bridge-v2a.service"
    PORT="8790"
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
  curl -s --max-time 5 "http://127.0.0.1:${PORT}/api/health" || true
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
  local from_env health backend model ok busy
  from_env=$(current_from_env)
  health=$(health_json)
  backend=$(json_field "$health" "d.get('backend','')")
  model=$(json_field "$health" "d.get('model') or '-'")
  ok=$(json_field "$health" "d.get('ok')")
  busy=$(json_field "$health" "','.join(r.get('id','?') for r in d.get('rooms',[]) if r.get('busy'))")
  echo "instance=$INSTANCE unit=$UNIT port=$PORT"
  echo "env BRIDGE_BACKEND=$from_env"
  echo "live backend=${backend:-?} model=$model ok=${ok:-?}"
  echo "busy rooms=${busy:-none}"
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

HEALTH=$(health_json)
BUSY=$(json_field "$HEALTH" "','.join(r.get('id','?') for r in d.get('rooms',[]) if r.get('busy'))")
if [ -n "$BUSY" ] && [ "$ALLOW_FORCE" -ne 1 ]; then
  die "refusing switch: turn in progress in room(s): $BUSY (wait for idle or pass --force)"
fi

BACKUP="${ENV_FILE}.bak.$(date +%Y%m%d%H%M%S)"
cp "$ENV_FILE" "$BACKUP"
echo "instance=$INSTANCE switch $FROM -> $TO (backup: $BACKUP)"

set_backend_in_env "$TO"
systemctl restart "$UNIT"

if wait_healthy "$TO"; then
  log_switch "$FROM" "$TO" ok
  echo "instance=$INSTANCE now on backend=$TO"
  show_status
  exit 0
fi

echo "bridge-backend: backend=$TO did not become healthy; rolling back to $FROM" >&2
cp "$BACKUP" "$ENV_FILE"
systemctl restart "$UNIT"
if wait_healthy "$FROM"; then
  log_switch "$FROM" "$TO" rolled-back
  die "rolled back to backend=$FROM (see journal: journalctl -u $UNIT -n 30)"
fi
log_switch "$FROM" "$TO" rollback-failed
die "rollback also failed; restore manually from $BACKUP and check: journalctl -u $UNIT -n 50"
