#!/usr/bin/env bash
# Deploy Avraxe OS on a host that may also run Sentinel, without touching it.
#
#   scripts/deploy.sh                                   loopback only, no public route
#   AVRAXE_DOMAIN=avraxe.example.com scripts/deploy.sh  also install the Traefik route
#
# Guarantees:
#   * operates only on Compose project "avraxe" (never sentinel-os or any other)
#   * refuses a host port already bound by something that is not Avraxe
#   * secrets: generated once, never printed; secrets/ is root-only (0700), each
#     file 0400 and owned by root or by the image's dedicated uid, which must not
#     belong to any host account
#   * takes a verified backup before changing a running stack
#   * if the new release does not become ready, puts the previous release back
#   * installs the Traefik route only when AVRAXE_DOMAIN is set and the release is
#     ready, atomically, into a file it owns (avraxe.yml) in the directory the
#     running Traefik actually reads
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib.sh
. scripts/lib.sh

DOMAIN="${AVRAXE_DOMAIN:-}"
if [[ -n "$DOMAIN" ]]; then
  [[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || die "invalid domain: $DOMAIN"
fi
[[ "$(id -u)" == 0 ]] || die "run as root: secrets are chowned to the container uid"

# 1. The port must be free, or already Avraxe's own.
if [[ -n "$(ss -ltnH "( sport = :$HOST_PORT )")" ]]; then
  owner="$(docker ps --filter "publish=$HOST_PORT" --format '{{.Label "com.docker.compose.project"}}' | sort -u)"
  [[ "$owner" == "$PROJECT" ]] || die "port $HOST_PORT is in use by '${owner:-a non-container process}'; choose AVRAXE_HOST_PORT"
fi

# 2. Resolve where the route goes before changing anything, so a bad Traefik
#    setup stops the deploy instead of leaving a release with no reachable route.
TRAEFIK_ENTRYPOINT="${TRAEFIK_ENTRYPOINT:-websecure}"
TRAEFIK_CERT_RESOLVER="${TRAEFIK_CERT_RESOLVER:-letsencrypt}"
traefik_dynamic_dir() {
  if [[ -n "${TRAEFIK_DYNAMIC_DIR:-}" ]]; then printf '%s\n' "$TRAEFIK_DYNAMIC_DIR"; return; fi
  # Ask the running Traefik which directory its file provider watches, and map
  # that container path to the host path mounted there.
  local ids id inner
  ids="$(docker ps --format '{{.ID}} {{.Image}}' | awk '$2 ~ /(^|\/)traefik(:|@|$)/ {print $1}')"
  [[ "$(wc -w <<<"$ids")" == 1 ]] || die "found $(wc -w <<<"$ids") Traefik containers; set TRAEFIK_DYNAMIC_DIR"
  id="$ids"
  inner="$(docker inspect -f '{{range .Args}}{{println .}}{{end}}' "$id" | sed -n 's/^--providers\.file\.directory=//p' | head -n1)"
  [[ -n "$inner" ]] || die "Traefik has no --providers.file.directory; set TRAEFIK_DYNAMIC_DIR"
  [[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$id")" == host || -n "${TRAEFIK_UPSTREAM_HOST:-}" ]] \
    || die "Traefik is not on the host network, so 127.0.0.1 would be its own loopback; set TRAEFIK_UPSTREAM_HOST"
  local args; args="$(docker inspect -f '{{range .Args}}{{println .}}{{end}}' "$id")"
  grep -q "^--entrypoints\.$TRAEFIK_ENTRYPOINT\.address=" <<<"$args" || die "Traefik has no entrypoint '$TRAEFIK_ENTRYPOINT'; set TRAEFIK_ENTRYPOINT"
  grep -q "^--certificatesresolvers\.$TRAEFIK_CERT_RESOLVER\." <<<"$args" || die "Traefik has no cert resolver '$TRAEFIK_CERT_RESOLVER'; set TRAEFIK_CERT_RESOLVER"
  docker inspect -f '{{range .Mounts}}{{.Destination}}	{{.Source}}{{println}}{{end}}' "$id" \
    | awk -F'\t' -v d="$inner" '$1 == d {print $2}' | head -n1
}
if [[ -n "$DOMAIN" ]]; then
  TRAEFIK_DIR="$(traefik_dynamic_dir)"
  [[ -n "$TRAEFIK_DIR" && -d "$TRAEFIK_DIR" ]] || die "Traefik dynamic directory not found on the host; set TRAEFIK_DYNAMIC_DIR"
  log "Traefik dynamic directory: $TRAEFIK_DIR"
fi

# 3. Build. Each release is its own image tag, so the previous one stays available.
export AVRAXE_IMAGE_TAG="${AVRAXE_IMAGE_TAG:-$(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . ':!secrets' || echo -dirty)}"
compose config --quiet
compose build
app_user="$(docker image inspect -f '{{.Config.User}}' "avraxe-os:$AVRAXE_IMAGE_TAG")"
APP_UID="${app_user%%:*}"; APP_GID="${app_user#*:}"; [[ "$app_user" == *:* ]] || APP_GID="$APP_UID"
[[ "$APP_UID" =~ ^[0-9]+$ && "$APP_UID" != 0 && "$APP_GID" =~ ^[0-9]+$ ]] || die "image must run as a numeric non-root uid:gid (got '$app_user')"
if getent passwd "$APP_UID" >/dev/null; then
  die "host account '$(getent passwd "$APP_UID" | cut -d: -f1)' has uid $APP_UID and could read Avraxe's secrets; rebuild with --build-arg AVRAXE_UID=<unused uid>"
fi

# 4. Secrets: created once, never overwritten, never echoed.
umask 077
mkdir -p secrets
chown 0:0 secrets && chmod 0700 secrets
if [[ ! -s secrets/postgres_password ]]; then
  openssl rand -hex 32 > secrets/postgres_password
  log "generated database password"
fi
printf 'postgresql://avraxe:%s@postgres:5432/avraxe' "$(cat secrets/postgres_password)" > secrets/.database_url.tmp
mv secrets/.database_url.tmp secrets/database_url
for optional in model_key embedding_key; do [[ -e "secrets/$optional" ]] || : > "secrets/$optional"; done
# postgres_password is read by the postgres entrypoint and the backup service, both as root.
chown 0:0 secrets/postgres_password
# database_url and the provider keys are read by migrate/app/worker as APP_UID.
chown "$APP_UID:$APP_GID" secrets/database_url secrets/model_key secrets/embedding_key
chmod 0400 secrets/*

# 5. Safety net for a running stack: a verified backup and the tag to return to.
previous="$(running_tag)"
if [[ -n "$previous" ]]; then
  dump="$(backup_now)" || die "pre-deploy backup failed; nothing changed"
  log "pre-deploy backup: $dump (release $previous)"
  mkdir -p "$STATE_DIR" && printf '%s\n' "$dump" > "$STATE_DIR/predeploy_backup"
fi

# 6. Start. Migrations run as a one-shot service before app/worker.
rollback() {
  log "release $AVRAXE_IMAGE_TAG did not become ready"
  compose ps -a || true
  compose logs --tail 30 migrate app worker || true
  if [[ -n "$previous" && "$previous" != "$AVRAXE_IMAGE_TAG" ]]; then
    log "restoring release $previous"
    # Migrations are additive, so the previous code runs on the newer schema.
    AVRAXE_IMAGE_TAG="$previous" compose up -d --no-deps app worker
    if wait_ready 60; then log "release $previous is serving again; route unchanged"; else log "release $previous is NOT ready either: see scripts/rollback.sh --restore"; fi
  fi
  exit 1
}
compose up -d --remove-orphans || rollback
wait_ready 60 || rollback
record_state "$AVRAXE_IMAGE_TAG" "$previous"
log "Avraxe ready on 127.0.0.1:$HOST_PORT (release $AVRAXE_IMAGE_TAG${previous:+, previous $previous})"

if [[ -z "$DOMAIN" ]]; then
  log "AVRAXE_DOMAIN not set: no public route installed (loopback only)"
  exit 0
fi

# 7. Route. Render, validate, then rename into place so Traefik never reads a partial file.
UPSTREAM_HOST="${TRAEFIK_UPSTREAM_HOST:-127.0.0.1}"
rendered="$(mktemp)"
trap 'rm -f "$rendered"' EXIT
sed -e "s/__AVRAXE_DOMAIN__/$DOMAIN/g" -e "s/__AVRAXE_HOST_PORT__/$HOST_PORT/g" \
    -e "s/__AVRAXE_UPSTREAM_HOST__/$UPSTREAM_HOST/g" -e "s/__TRAEFIK_ENTRYPOINT__/$TRAEFIK_ENTRYPOINT/g" \
    -e "s/__TRAEFIK_CERT_RESOLVER__/$TRAEFIK_CERT_RESOLVER/g" deploy/traefik/avraxe.yml.template > "$rendered"
if grep -q '__[A-Z_]*__' "$rendered"; then die "template not fully rendered"; fi
if command -v python3 >/dev/null && python3 -c 'import yaml' 2>/dev/null; then python3 -c 'import sys,yaml; yaml.safe_load(open(sys.argv[1]))' "$rendered"; fi
install -m 0644 "$rendered" "$TRAEFIK_DIR/.avraxe.yml.tmp"
mv "$TRAEFIK_DIR/.avraxe.yml.tmp" "$TRAEFIK_DIR/avraxe.yml"
log "route installed for https://$DOMAIN in $TRAEFIK_DIR/avraxe.yml — DNS for $DOMAIN must point at this host"

cat <<MSG
[avraxe-deploy] Next, once only:
  docker compose -p $PROJECT run --rm migrate bootstrap --tenant "<name>" --owner "<name>"
  (prints the owner token once; store it in a password manager)
MSG
