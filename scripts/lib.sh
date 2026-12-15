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
[[ -S /var/run/docker.sock ]] && export AVRAXE_DOCKER_GID="${AVRAXE_DOCKER_GID:-$(stat -c %g /var/run/docker.sock)}"

compose() { docker compose -p "$PROJECT" -f docker-compose.yml "$@"; }
log() { printf '[avraxe-%s] %s\n' "${LOG_TAG:-deploy}" "$*"; }
die() { log "$*"; exit 1; }

[[ "$PROJECT" =~ ^avraxe(-[a-z0-9]+)?$ ]] || die "AVRAXE_PROJECT must be avraxe or avraxe-<suffix>"
[[ "$HOST_PORT" =~ ^[0-9]+$ && "$HOST_PORT_B" =~ ^[0-9]+$ ]] || die "invalid AVRAXE_HOST_PORT / AVRAXE_HOST_PORT_B"
command -v docker >/dev/null || die "docker is required"

# Every long-running service. The API replicas are rolled one at a time.
API_SERVICES=(app app-b)
# shellcheck disable=SC2034  # used by the scripts that source this file
SUPPORT_SERVICES=(postgres backup sandbox-egress sandbox-broker)

# The optional embedding server, as deploy.sh last configured it (.deploy/embeddings.env).
load_embedding_state() {
  [[ -f "$STATE_DIR/embeddings.env" ]] || return 0
  # shellcheck disable=SC1091
  . "$STATE_DIR/embeddings.env"
  [[ " ${SUPPORT_SERVICES[*]} " == *" embeddings "* ]] || SUPPORT_SERVICES+=(embeddings)
}
load_embedding_state

# prefetch_embedding_model <model> <revision>: put the pinned model into the embedding_models
# volume, once. The serving container runs offline on an internal network, so the download
# happens here, in a throwaway container of the same image with ordinary outbound access.
prefetch_embedding_model() {
  local image volume="${PROJECT}_embedding_models" name="${PROJECT}-embedding-fetch" snapshot
  image="$(compose --profile embeddings config --images embeddings)" || return 1
  snapshot="/data/models--${1//\//--}/snapshots/$2"
  docker volume create "$volume" >/dev/null
  if docker run --rm --network none -v "$volume:/data:ro" --entrypoint sh "$image" -c "test -f '$snapshot/config.json'"; then
    return 0
  fi
  log "fetching embedding model $1@$2"
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --cap-drop ALL --security-opt no-new-privileges -v "$volume:/data" \
    -e HUGGINGFACE_HUB_CACHE=/data "$image" --model-id "$1" --revision "$2" --port 8080 >/dev/null || return 1
  local ready=1
  for _ in $(seq 1 150); do
    if docker logs "$name" 2>&1 | grep -q 'Ready'; then ready=0; break; fi
    [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" == true ]] || break
    sleep 2
  done
  docker logs --tail 5 "$name" 2>&1 | sed 's/^/  /' >&2 || true
  docker rm -f "$name" >/dev/null 2>&1 || true
  # Files are written by root inside the fetcher; the server reads them as the app uid.
  [[ "$ready" == 0 ]] && docker run --rm --network none -v "$volume:/data" --entrypoint sh "$image" -c "chmod -R a+rX /data"
}

# Image tag of the running app container, or nothing.
running_tag() {
  local id
  id="$(compose ps -q app 2>/dev/null | head -n1)"
  [[ -n "$id" ]] || return 0
  docker inspect -f '{{.Config.Image}}' "$id" | sed -n 's/^avraxe-os://p'
}

# health <service>: healthy | starting | unhealthy | running (no healthcheck) | missing
# health <service>: the worst state over every replica of the service (the worker runs several).
health() {
  local ids id st worst=""
  ids="$(compose ps -aq "$1" 2>/dev/null)"
  [[ -n "$ids" ]] || { echo missing; return; }
  for id in $ids; do
    st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id")"
    case "$st" in healthy|running) [[ -n "$worst" ]] || worst="$st" ;; *) worst="$st"; break ;; esac
  done
  echo "$worst"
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

# Image retention. Host-wide cleanup jobs (e.g. a daily `docker image prune -a`)
# delete every image no container references. The sandbox images run only on demand
# and the previous release image only on rollback, so without a reference they are
# removed and the broker turns unhealthy, off-site snapshots fail and rollback has no
# image to return to. A created-but-never-started container per image is the reference:
# `docker image prune -a` never removes an image a container (running or not) uses.
# Pins carry no Compose or broker labels, so neither Compose nor the broker adopts them.
SANDBOX_PROFILES=(shell browser agents kali)
pin_name() { printf '%s-pin-%s' "$PROJECT" "$1"; }

# pin_image <pin-suffix> <image>: (re)create the pin so it references the image's current id.
pin_image() {
  local name want have
  name="$(pin_name "$1")"
  want="$(docker image inspect -f '{{.Id}}' "$2" 2>/dev/null)" || return 1
  have="$(docker inspect -f '{{.Image}}' "$name" 2>/dev/null || true)"
  [[ "$have" == "$want" ]] && return 0
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker create --name "$name" --label "avraxe.pin=$PROJECT" --network none \
    --entrypoint /bin/true "$2" >/dev/null
}

# pin_images [<tag>...]: pin each installed sandbox profile and the given app release tags;
# drop pins of app releases not listed (so deploy.sh's pruning of old releases still works).
pin_images() {
  local p t keep=" " c
  for p in "${SANDBOX_PROFILES[@]}"; do
    docker image inspect "avraxe-sandbox-$p:1" >/dev/null 2>&1 && pin_image "sandbox-$p" "avraxe-sandbox-$p:1"
  done
  for t in "$@"; do
    [[ -n "$t" ]] || continue
    pin_image "release-$t" "avraxe-os:$t" && keep+="$(pin_name "release-$t") "
  done
  for c in $(docker ps -a --filter "label=avraxe.pin=$PROJECT" --format '{{.Names}}'); do
    [[ "$c" == "$(pin_name release-)"* && "$keep" != *" $c "* ]] && docker rm -f "$c" >/dev/null 2>&1
  done
  return 0
}

# Installed sandbox profiles are recorded so a missing image can be told apart from a
# profile that was never installed.
record_sandbox_profiles() {
  local p out=()
  for p in "${SANDBOX_PROFILES[@]}"; do docker image inspect "avraxe-sandbox-$p:1" >/dev/null 2>&1 && out+=("$p"); done
  mkdir -p "$STATE_DIR" && printf '%s\n' "${out[@]}" > "$STATE_DIR/sandbox_profiles"
}

# build_sandbox_profile <profile>: build from this checkout's deploy/sandbox, at low priority.
build_sandbox_profile() {
  nice -n 10 docker build -q -t "avraxe-sandbox-$1:1" -f "deploy/sandbox/$1.Dockerfile" deploy/sandbox >/dev/null
}
