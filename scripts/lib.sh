# shellcheck shell=bash
# Shared helpers for deploy.sh, rollback.sh and the ops scripts. Sourced, never executed.
# Everything here operates on one Avraxe Compose project only (default "avraxe").

# AVRAXE_PROJECT exists for staging copies on the same host (e.g. avraxe-staging);
# it can only ever name an avraxe project.
PROJECT="${AVRAXE_PROJECT:-avraxe}"
HOST_PORT="${AVRAXE_HOST_PORT:-3100}"
HOST_PORT_B="${AVRAXE_HOST_PORT_B:-$((HOST_PORT + 1))}"
STATE_DIR="${AVRAXE_STATE_DIR:-.deploy}"
export AVRAXE_PROJECT="$PROJECT" AVRAXE_HOST_PORT="$HOST_PORT" AVRAXE_HOST_PORT_B="$HOST_PORT_B"
if [[ -z "${AVRAXE_SANDBOX_POLICY:-}" && -f config/sandbox-policy.json ]]; then export AVRAXE_SANDBOX_POLICY=./config/sandbox-policy.json; fi
[[ -S /var/run/docker.sock ]] && export AVRAXE_DOCKER_GID="${AVRAXE_DOCKER_GID:-$(stat -c %g /var/run/docker.sock)}"

compose() { docker compose -p "$PROJECT" -f docker-compose.yml "$@"; }
log() { printf '[avraxe-%s] %s\n' "${LOG_TAG:-deploy}" "$*"; }
die() { log "$*"; exit 1; }

[[ "$PROJECT" =~ ^avraxe(-[a-z0-9]+)?$ ]] || die "AVRAXE_PROJECT must be avraxe or avraxe-<suffix>"
[[ "$HOST_PORT" =~ ^[0-9]+$ && "$HOST_PORT_B" =~ ^[0-9]+$ ]] || die "invalid AVRAXE_HOST_PORT / AVRAXE_HOST_PORT_B"
command -v docker >/dev/null || die "docker is required"

# Every long-running service. The API replicas are rolled one at a time.
API_SERVICES=(app app-b)
SUPPORT_SERVICES=(postgres backup sandbox-egress sandbox-broker)

# Image tag of the running app container, or nothing.
running_tag() {
  local id
  id="$(compose ps -q app 2>/dev/null | head -n1)"
  [[ -n "$id" ]] || return 0
  docker inspect -f '{{.Config.Image}}' "$id" | sed -n 's/^avraxe-os://p'
}

# health <service>: healthy | starting | unhealthy | running (no healthcheck) | missing
health() {
  local id
  id="$(compose ps -q "$1" 2>/dev/null | head -n1)"
  [[ -n "$id" ]] || { echo missing; return; }
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id"
}

# wait_healthy <tries> <service>...: every named service reports healthy (or running, without a healthcheck).
wait_healthy() {
  local tries="$1"; shift
  local s ok
  for _ in $(seq 1 "$tries"); do
    ok=1
    for s in "$@"; do
      case "$(health "$s")" in healthy|running) ;; *) ok=0 ;; esac
    done
    [[ "$ok" == 1 ]] && return 0
    sleep 2
  done
  return 1
}

# Ready means: both API replicas healthy (database reachable, migrations current),
# the worker running and the sandbox broker healthy.
wait_ready() {
  wait_healthy "${1:-60}" "${API_SERVICES[@]}" worker sandbox-broker \
    && curl -fsS --noproxy '*' "http://127.0.0.1:$HOST_PORT/readyz" >/dev/null 2>&1
}

# roll <tag>: replace the API replicas one at a time (each must be healthy before
# the next goes), then the worker. With Traefik balancing over both replicas and
# retrying connection failures, clients see no gap.
roll() {
  local tag="$1" s
  for s in "${API_SERVICES[@]}"; do
    AVRAXE_IMAGE_TAG="$tag" compose up -d --no-deps "$s" || return 1
    wait_healthy 45 "$s" || { log "$s did not become healthy on $tag"; return 1; }
  done
  AVRAXE_IMAGE_TAG="$tag" compose up -d --no-deps worker || return 1
  wait_healthy 30 worker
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
