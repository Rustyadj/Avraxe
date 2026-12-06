#!/usr/bin/env bash
# Deploy Avraxe OS on a host that may also run Sentinel, without touching it.
#
#   AVRAXE_DOMAIN=avraxe.example.com scripts/deploy.sh
#
# Guarantees:
#   * operates only on Compose project "avraxe" (never sentinel-os or any other)
#   * refuses a host port already bound by something that is not Avraxe
#   * generates secrets once, mode 600, never prints them
#   * installs the Traefik route only after Avraxe reports ready, atomically,
#     and only into a file it owns (avraxe.yml)
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=avraxe
DOMAIN="${AVRAXE_DOMAIN:?Set AVRAXE_DOMAIN to the public host name for Avraxe}"
HOST_PORT="${AVRAXE_HOST_PORT:-3100}"
TRAEFIK_DIR="${TRAEFIK_DYNAMIC_DIR:-/etc/traefik/dynamic}"
compose() { docker compose -p "$PROJECT" -f docker-compose.yml "$@"; }
log() { printf '[avraxe-deploy] %s\n' "$*"; }

[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { log "invalid domain: $DOMAIN"; exit 1; }
[[ "$HOST_PORT" =~ ^[0-9]+$ ]] || { log "invalid AVRAXE_HOST_PORT"; exit 1; }
command -v docker >/dev/null || { log "docker is required"; exit 1; }

# 1. The port must be free, or already Avraxe's own.
if ss -ltnH "( sport = :$HOST_PORT )" | grep -q .; then
  owner="$(docker ps --filter "publish=$HOST_PORT" --format '{{.Label "com.docker.compose.project"}}' | sort -u)"
  [[ "$owner" == "$PROJECT" ]] || { log "port $HOST_PORT is in use by '${owner:-a non-container process}'; choose AVRAXE_HOST_PORT"; exit 1; }
fi

# 2. Secrets: created once, never overwritten, never echoed.
umask 077
mkdir -p secrets
if [[ ! -s secrets/postgres_password ]]; then
  openssl rand -hex 32 > secrets/postgres_password
  log "generated database password"
fi
printf 'postgresql://avraxe:%s@postgres:5432/avraxe' "$(cat secrets/postgres_password)" > secrets/database_url
for optional in model_key embedding_key; do [[ -e "secrets/$optional" ]] || : > "secrets/$optional"; done
chmod 600 secrets/*

# 3. Build and start. Migrations run as a one-shot service before app/worker.
export AVRAXE_HOST_PORT="$HOST_PORT"
export AVRAXE_IMAGE_TAG="${AVRAXE_IMAGE_TAG:-$(git rev-parse --short HEAD)}"
compose config --quiet
compose build
compose up -d --remove-orphans

# 4. Ready means: database reachable and every migration applied.
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$HOST_PORT/readyz" >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[[ "${ready:-}" == 1 ]] || { log "Avraxe did not become ready; route NOT installed"; compose ps; exit 1; }
log "Avraxe ready on 127.0.0.1:$HOST_PORT (image $AVRAXE_IMAGE_TAG)"

# 5. Route. Render, validate, then rename into place so Traefik never reads a partial file.
rendered="$(mktemp)"
sed -e "s/__AVRAXE_DOMAIN__/$DOMAIN/g" -e "s/__AVRAXE_HOST_PORT__/$HOST_PORT/g" deploy/traefik/avraxe.yml.template > "$rendered"
if grep -q '__AVRAXE_' "$rendered"; then log "template not fully rendered"; exit 1; fi
if command -v python3 >/dev/null && python3 -c 'import yaml' 2>/dev/null; then python3 -c 'import sys,yaml; yaml.safe_load(open(sys.argv[1]))' "$rendered"; fi
install -m 0644 "$rendered" "$TRAEFIK_DIR/.avraxe.yml.tmp"
mv "$TRAEFIK_DIR/.avraxe.yml.tmp" "$TRAEFIK_DIR/avraxe.yml"
rm -f "$rendered"
log "route installed for https://$DOMAIN — DNS for $DOMAIN must point at this host"

cat <<MSG
[avraxe-deploy] Next, once only:
  docker compose -p $PROJECT run --rm migrate bootstrap --tenant "<name>" --owner "<name>"
  (prints the owner token once; store it in a password manager)
MSG
