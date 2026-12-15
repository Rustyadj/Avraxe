#!/usr/bin/env bash
# Deploy Avraxe OS on a host that may also run Sentinel, without touching it.
#
#   scripts/deploy.sh                                   loopback only, no public route
#   AVRAXE_DOMAIN=avraxe.example.com scripts/deploy.sh  also install the Traefik route
#   AVRAXE_SANDBOX_BROWSER=1 scripts/deploy.sh          also build the browser sandbox image (~3.7 GB)
#   AVRAXE_SANDBOX_AGENTS=1 scripts/deploy.sh           also build the agent-runtime image (Claude Code, Codex, Hermes; ~2 GB)
#   AVRAXE_SANDBOX_KALI=1 scripts/deploy.sh             also build the Kali assessment image (authorized, scoped engagements only)
#
# Guarantees:
#   * operates only on Compose project "avraxe" (never sentinel-os or any other)
#   * refuses host ports already bound by something that is not Avraxe
#   * secrets: generated once, never printed; secrets/ is root-only (0700), each
#     file 0400 and owned by root or by the image's dedicated uid, which must not
#     belong to any host account
#   * validates configuration with the release's own code before changing anything
#   * takes a verified backup before changing a running stack
#   * migrates once, then replaces the two API replicas one at a time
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
  if [[ -n "${AVRAXE_EXPECTED_DNS_IPS:-}" ]]; then
    read -r -a dns_addresses <<< "$AVRAXE_EXPECTED_DNS_IPS"
    bash scripts/check-public-https.sh --dns-only "$DOMAIN" "${dns_addresses[@]}"
  fi
fi
[[ "$(id -u)" == 0 ]] || die "run as root: secrets are chowned to the container uid"

# 1. The ports must be free, or already Avraxe's own.
for port in "$HOST_PORT" "$HOST_PORT_B"; do
  if [[ -n "$(ss -ltnH "( sport = :$port )")" ]]; then
    owner="$(docker ps --filter "publish=$port" --format '{{.Label "com.docker.compose.project"}}' | sort -u)"
    [[ "$owner" == "$PROJECT" ]] || die "port $port is in use by '${owner:-a non-container process}'; choose AVRAXE_HOST_PORT / AVRAXE_HOST_PORT_B"
  fi
done

# 2. Resolve where the route goes before changing anything, so a bad Traefik
#    setup stops the deploy instead of leaving a release with no reachable route.
TRAEFIK_ENTRYPOINT="${TRAEFIK_ENTRYPOINT:-websecure}"
TRAEFIK_CERT_RESOLVER="${TRAEFIK_CERT_RESOLVER:-letsencrypt}"
traefik_dynamic_dir() {
  if [[ -n "${TRAEFIK_DYNAMIC_DIR:-}" ]]; then printf '%s\n' "$TRAEFIK_DYNAMIC_DIR"; return; fi
  # Ask the running Traefik which directory its file provider watches, and map
  # that container path to the host path mounted there.
  local ids id inner args
  ids="$(docker ps --format '{{.ID}} {{.Image}}' | awk '$2 ~ /(^|\/)traefik(:|@|$)/ {print $1}')"
  [[ "$(wc -w <<<"$ids")" == 1 ]] || die "found $(wc -w <<<"$ids") Traefik containers; set TRAEFIK_DYNAMIC_DIR"
  id="$ids"
  args="$(docker inspect -f '{{range .Args}}{{println .}}{{end}}' "$id")"
  inner="$(sed -n 's/^--providers\.file\.directory=//p' <<<"$args" | head -n1)"
  [[ -n "$inner" ]] || die "Traefik has no --providers.file.directory; set TRAEFIK_DYNAMIC_DIR"
  [[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$id")" == host || -n "${TRAEFIK_UPSTREAM_HOST:-}" ]] \
    || die "Traefik is not on the host network, so 127.0.0.1 would be its own loopback; set TRAEFIK_UPSTREAM_HOST"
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
export AVRAXE_IMAGE_TAG="${AVRAXE_IMAGE_TAG:-$(git rev-parse --short HEAD)$(git diff --quiet HEAD -- . ':!secrets' ':!config' || echo -dirty)}"
compose build app
app_user="$(docker image inspect -f '{{.Config.User}}' "avraxe-os:$AVRAXE_IMAGE_TAG")"
APP_UID="${app_user%%:*}"; APP_GID="${app_user#*:}"; [[ "$app_user" == *:* ]] || APP_GID="$APP_UID"
[[ "$APP_UID" =~ ^[0-9]+$ && "$APP_UID" != 0 && "$APP_GID" =~ ^[0-9]+$ ]] || die "image must run as a numeric non-root uid:gid (got '$app_user')"
for uid in "$APP_UID" 10002; do
  if getent passwd "$uid" >/dev/null; then
    die "host account '$(getent passwd "$uid" | cut -d: -f1)' has uid $uid; Avraxe's container uids must match no host account"
  fi
done
build_sandbox_profile shell
# Optional profiles: built when asked for, and rebuilt whenever already installed so they
# keep the current supervisor (agentd) and base-image fixes.
for profile in browser agents kali; do
  flag="AVRAXE_SANDBOX_${profile^^}"
  if [[ "${!flag:-0}" == 1 ]] || docker image inspect "avraxe-sandbox-$profile:1" >/dev/null 2>&1; then
    log "building sandbox profile $profile"
    build_sandbox_profile "$profile"
  fi
done
record_sandbox_profiles

# Host-editable, non-secret configuration. The sandbox policy starts as the
# repository default (shell only, no network, no tool secrets); edit it, then
# `docker compose -p avraxe kill -s HUP sandbox-broker sandbox-egress`.
mkdir -p config && chmod 0755 config
[[ -f config/sandbox-policy.json ]] || install -m 0644 deploy/sandbox/policy.json config/sandbox-policy.json

# 4. Secrets: created once, never overwritten, never echoed.
umask 077
mkdir -p secrets/tools
chown 0:0 secrets && chmod 0700 secrets
gen() { [[ -s "secrets/$1" ]] || { openssl rand -hex 32 > "secrets/$1"; log "generated $1"; }; }
gen postgres_password; gen sandbox_token; gen egress_key
printf 'postgresql://avraxe:%s@postgres:5432/avraxe' "$(cat secrets/postgres_password)" > secrets/.database_url.tmp
mv secrets/.database_url.tmp secrets/database_url
for optional in model_key embedding_key telnyx_key voice_key native_bridge_key host_ops_key; do [[ -e "secrets/$optional" ]] || : > "secrets/$optional"; done
# postgres_password is read by the postgres entrypoint and the backup service, both as root.
chown 0:0 secrets/postgres_password
# Everything else is read by Avraxe processes as APP_UID; tool credentials only by the broker.
chown "$APP_UID:$APP_GID" secrets/database_url secrets/model_key secrets/embedding_key secrets/telnyx_key secrets/voice_key secrets/native_bridge_key secrets/host_ops_key secrets/sandbox_token secrets/egress_key
find secrets -maxdepth 1 -type f -exec chmod 0400 {} +
chown -R "$APP_UID:$APP_GID" secrets/tools && chmod 0500 secrets/tools
find secrets/tools -type f -exec chmod 0400 {} +
# Model provider keys (keyFile entries of AVRAXE_MODEL_PROVIDERS_FILE), read by the API and worker only.
mkdir -p secrets/providers && chown -R "$APP_UID:$APP_GID" secrets/providers && chmod 0500 secrets/providers
find secrets/providers -type f -exec chmod 0400 {} +

# Optional CPU embedding server (docker-compose.yml service "embeddings"). AVRAXE_EMBEDDINGS=1
# enables it and is remembered; AVRAXE_EMBEDDINGS=0 disables it (recall falls back to lexical).
LOCAL_EMBEDDING_URL=http://embeddings:8080/v1/embeddings
if [[ "${AVRAXE_EMBEDDINGS:-}" == 0 && -f "$STATE_DIR/embeddings.env" ]]; then
  compose rm -sf embeddings >/dev/null 2>&1 || true
  rm -f "$STATE_DIR/embeddings.env"
  unset COMPOSE_PROFILES AVRAXE_EMBEDDING_URL AVRAXE_EMBEDDING_MODEL AVRAXE_EMBEDDING_REVISION AVRAXE_EMBEDDING_QUERY_PREFIX
  kept=(); for svc in "${SUPPORT_SERVICES[@]}"; do [[ "$svc" == embeddings ]] || kept+=("$svc"); done; SUPPORT_SERVICES=("${kept[@]}")
  log "embedding server disabled; recall is lexical until another embedder is configured"
elif [[ "${AVRAXE_EMBEDDINGS:-}" == 1 || -f "$STATE_DIR/embeddings.env" ]]; then
  [[ -z "${AVRAXE_EMBEDDING_URL:-}" || "$AVRAXE_EMBEDDING_URL" == "$LOCAL_EMBEDDING_URL" ]] ||
    die "AVRAXE_EMBEDDINGS=1 serves embeddings locally; unset AVRAXE_EMBEDDING_URL ($AVRAXE_EMBEDDING_URL) first"
  if [[ ! -s secrets/embedding_key ]]; then
    chmod 0600 secrets/embedding_key && openssl rand -hex 32 > secrets/embedding_key && chmod 0400 secrets/embedding_key
    log "generated embedding_key"
  fi
  tei_model="${AVRAXE_TEI_MODEL:-BAAI/bge-small-en-v1.5}"
  tei_revision="${AVRAXE_TEI_REVISION:-5c38ec7c405ec4b44b94cc5a9bb96e735b38267a}"
  export COMPOSE_PROFILES=embeddings
  prefetch_embedding_model "$tei_model" "$tei_revision" || die "could not fetch $tei_model@$tei_revision; nothing changed"
  # Every ops script (lib.sh) loads this, so a rollback or restart keeps the same embedder.
  mkdir -p "$STATE_DIR"
  {
    printf 'export COMPOSE_PROFILES=embeddings AVRAXE_APP_UID=%q AVRAXE_APP_GID=%q\n' "$APP_UID" "$APP_GID"
    printf 'export AVRAXE_TEI_MODEL=%q AVRAXE_TEI_REVISION=%q\n' "$tei_model" "$tei_revision"
    printf 'export AVRAXE_EMBEDDING_URL=%q AVRAXE_EMBEDDING_MODEL=%q AVRAXE_EMBEDDING_REVISION=%q\n' "$LOCAL_EMBEDDING_URL" "$tei_model" "$tei_revision"
    # BGE v1.5 retrieval instruction for queries; passages are embedded as-is.
    printf 'export AVRAXE_EMBEDDING_QUERY_PREFIX=%q\n' "${AVRAXE_EMBEDDING_QUERY_PREFIX-Represent this sentence for searching relevant passages: }"
  } > "$STATE_DIR/embeddings.env.tmp" && mv "$STATE_DIR/embeddings.env.tmp" "$STATE_DIR/embeddings.env"
  load_embedding_state
  log "embedding server: $tei_model@$tei_revision (CPU)"
fi

# The egress proxy must never reach this host: deny all of its addresses.
AVRAXE_EGRESS_DENY="$(hostname -I 2>/dev/null | tr -s ' ' '\n' | grep -v '^$' | paste -sd, -)"
export AVRAXE_EGRESS_DENY

# 5. Validate configuration with this release's code before touching the running stack.
AVRAXE_IMAGE_TAG="$AVRAXE_IMAGE_TAG" scripts/validate-config.sh || die "configuration is invalid; nothing changed"

# 6. Safety net for a running stack: a verified backup and the tag to return to.
previous="$(running_tag)"
if [[ -n "$previous" ]]; then
  dump="$(backup_now)" || die "pre-deploy backup failed; nothing changed"
  log "pre-deploy backup: $dump (release $previous)"
  mkdir -p "$STATE_DIR" && printf '%s\n' "$dump" > "$STATE_DIR/predeploy_backup"
fi

rollback() {
  log "release $AVRAXE_IMAGE_TAG did not become ready"
  compose ps -a || true
  compose logs --tail 30 migrate app app-b worker sandbox-broker || true
  if [[ -n "$previous" && "$previous" != "$AVRAXE_IMAGE_TAG" ]]; then
    log "restoring release $previous"
    # Migrations are additive, so the previous code runs on the newer schema.
    AVRAXE_IMAGE_TAG="$previous" compose up -d --no-deps sandbox-egress sandbox-broker || true
    if roll "$previous" && wait_ready 60; then log "release $previous is serving again; route unchanged"
    else log "release $previous is NOT ready either: see scripts/rollback.sh --restore"; fi
  fi
  exit 1
}

# 7. Supporting services (recreated only when their configuration changed).
compose up -d --no-deps "${SUPPORT_SERVICES[@]}" || rollback
wait_healthy 60 postgres sandbox-egress sandbox-broker || rollback
if [[ " ${SUPPORT_SERVICES[*]} " == *" embeddings "* ]]; then wait_healthy 60 embeddings || rollback; fi

# 8. Migrations, once, before any new code serves.
compose run --rm --no-deps -T migrate || rollback

# 9. Rolling replacement of the API replicas, then the worker.
roll "$AVRAXE_IMAGE_TAG" || rollback
wait_ready 60 || rollback
record_state "$AVRAXE_IMAGE_TAG" "$previous"
log "Avraxe ready on 127.0.0.1:$HOST_PORT and :$HOST_PORT_B (release $AVRAXE_IMAGE_TAG${previous:+, previous $previous})"

# Keep the current, previous and one older release image. Only release tags
# (commit hashes) are pruned; any other avraxe-os tag is not this script's.
keep="$(printf '%s\n' "$AVRAXE_IMAGE_TAG" "$previous" | grep -v '^$' | sort -u)"
old_tags="$(docker images avraxe-os --format '{{.CreatedAt}}\t{{.Tag}}' | sort -r | cut -f2 \
  | { grep -E '^[0-9a-f]{7,40}(-dirty)?$' || true; } | { grep -vxF "$keep" || true; } | tail -n +2)"
for old in $old_tags; do docker rmi "avraxe-os:$old" >/dev/null 2>&1 || true; done
# Pin what must survive host-wide image pruning: sandbox images, current and previous release.
# shellcheck disable=SC2086 # one tag per word
pin_images $keep

if [[ -z "$DOMAIN" ]]; then
  log "AVRAXE_DOMAIN not set: no public route installed (loopback only)"
  exit 0
fi

# 10. Route. Render, validate, then rename into place so Traefik never reads a partial file.
# AVRAXE_ROUTE_SCOPE=mcp publishes only POST /mcp (ChatGPT voice gateway); the choice persists.
ROUTE_SCOPE="${AVRAXE_ROUTE_SCOPE:-$(cat "$STATE_DIR/route_scope" 2>/dev/null || echo full)}"
case "$ROUTE_SCOPE" in
  mcp) TEMPLATE=deploy/traefik/avraxe-mcp.yml.template ;;
  full) TEMPLATE=deploy/traefik/avraxe.yml.template ;;
  *) die "AVRAXE_ROUTE_SCOPE must be full or mcp" ;;
esac
UPSTREAM_HOST="${TRAEFIK_UPSTREAM_HOST:-127.0.0.1}"
rendered="$(mktemp)"
trap 'rm -f "$rendered"' EXIT
sed -e "s/__AVRAXE_DOMAIN__/$DOMAIN/g" -e "s/__AVRAXE_HOST_PORT__/$HOST_PORT/g" -e "s/__AVRAXE_HOST_PORT_B__/$HOST_PORT_B/g" \
    -e "s/__AVRAXE_UPSTREAM_HOST__/$UPSTREAM_HOST/g" -e "s/__TRAEFIK_ENTRYPOINT__/$TRAEFIK_ENTRYPOINT/g" \
    -e "s/__TRAEFIK_CERT_RESOLVER__/$TRAEFIK_CERT_RESOLVER/g" "$TEMPLATE" > "$rendered"
if grep -q '__[A-Z_]*__' "$rendered"; then die "template not fully rendered"; fi
if command -v python3 >/dev/null && python3 -c 'import yaml' 2>/dev/null; then python3 -c 'import sys,yaml; yaml.safe_load(open(sys.argv[1]))' "$rendered"; fi
install -m 0644 "$rendered" "$TRAEFIK_DIR/.avraxe.yml.tmp"
mv "$TRAEFIK_DIR/.avraxe.yml.tmp" "$TRAEFIK_DIR/avraxe.yml"
printf '%s\n' "$ROUTE_SCOPE" > "$STATE_DIR/route_scope"
log "route ($ROUTE_SCOPE) installed for https://$DOMAIN in $TRAEFIK_DIR/avraxe.yml — DNS for $DOMAIN must point at this host"

cat <<MSG
[avraxe-deploy] Next, once only:
  docker compose -p $PROJECT run --rm --no-deps migrate bootstrap --tenant "<name>" --owner "<name>"
  (prints the owner token once; store it in a password manager)
MSG
