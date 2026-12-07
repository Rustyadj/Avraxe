# shellcheck shell=bash
# Shared helpers for deploy.sh and rollback.sh. Sourced, never executed.
# Everything here operates on one Avraxe Compose project only (default "avraxe").

# AVRAXE_PROJECT exists for staging copies on the same host (e.g. avraxe-staging);
# it can only ever name an avraxe project.
PROJECT="${AVRAXE_PROJECT:-avraxe}"
HOST_PORT="${AVRAXE_HOST_PORT:-3100}"
STATE_DIR="${AVRAXE_STATE_DIR:-.deploy}"
export AVRAXE_HOST_PORT="$HOST_PORT"

compose() { docker compose -p "$PROJECT" -f docker-compose.yml "$@"; }
log() { printf '[avraxe-%s] %s\n' "${LOG_TAG:-deploy}" "$*"; }
die() { log "$*"; exit 1; }

[[ "$PROJECT" =~ ^avraxe(-[a-z0-9]+)?$ ]] || die "AVRAXE_PROJECT must be avraxe or avraxe-<suffix>"
[[ "$HOST_PORT" =~ ^[0-9]+$ ]] || die "invalid AVRAXE_HOST_PORT"
command -v docker >/dev/null || die "docker is required"

# Image tag of the running app container, or nothing.
running_tag() {
  local id
  id="$(compose ps -q app 2>/dev/null | head -n1)"
  [[ -n "$id" ]] || return 0
  docker inspect -f '{{.Config.Image}}' "$id" | sed -n 's/^avraxe-os://p'
}

# Ready means: /readyz passes (database reachable, migrations current) and the
# worker container is running.
wait_ready() {
  local tries="${1:-60}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS --noproxy '*' "http://127.0.0.1:$HOST_PORT/readyz" >/dev/null 2>&1 \
       && [[ -n "$(compose ps -q --status running worker)" ]]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# One verified backup now, through the running backup service. Prints the dump path
# inside the container (/backups/...). Fails if the stack is not running.
backup_now() {
  compose exec -T backup bash /scripts/backup.sh | sed -n 's/.*"file":"\([^"]*\)".*/\1/p'
}

# record_state <current> [<previous>]: a redeploy of the same release keeps the
# recorded previous release, so rollback still has somewhere to go.
record_state() {
  mkdir -p "$STATE_DIR"
  if [[ -n "${2:-}" && "$2" != "$1" ]]; then printf '%s\n' "$2" > "$STATE_DIR/previous_tag"; fi
  printf '%s\n' "$1" > "$STATE_DIR/current_tag"
}
