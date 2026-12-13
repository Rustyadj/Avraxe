#!/usr/bin/env bash
# Validate Avraxe's configuration with the release's own code, without touching
# the running stack. Used by deploy.sh; safe to run any time.
#   AVRAXE_IMAGE_TAG=<tag> scripts/validate-config.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export LOG_TAG=validate
# shellcheck source=scripts/lib.sh
. scripts/lib.sh
tag="${AVRAXE_IMAGE_TAG:?set AVRAXE_IMAGE_TAG}"
image="avraxe-os:$tag"
docker image inspect "$image" >/dev/null 2>&1 || die "image $image is not built"
fail=0
check() { if "$@"; then :; else fail=1; fi; }

# Compose file renders with this environment.
check compose config --quiet

# .env: only known keys, so a typo cannot silently fall back to a default.
if [[ -f .env ]]; then
  # Compose declares application variables. Keep script-only operational keys explicit.
  compose_keys="$(sed -nE 's/.*\$\{(AVRAXE_[A-Z0-9_]+):[-+?].*/\1/p' docker-compose.yml | sort -u | paste -sd'|')"
  operational_keys='AVRAXE_(EMBEDDINGS|SANDBOX_AUDIT_DAYS|OFFSITE_REMOTE|OFFSITE_RETENTION_DAYS|BACKUP_RECIPIENTS|ALERT_WEBHOOK|MONITOR_DISK_WARN|MONITOR_DISK_CRIT|MONITOR_MEM_WARN|MONITOR_BACKUP_MAX_AGE_HOURS)'
  known="^(${compose_keys}|${operational_keys})=|^#|^$"
  bad="$(grep -vE "$known" .env | cut -d= -f1 || true)"
  [[ -z "$bad" ]] || { log ".env has unknown keys: $(echo "$bad" | paste -sd' ')"; fail=1; }
fi

# Application configuration, loaded by the release's config.ts with the real secrets.
check compose run --rm --no-deps -T --entrypoint node migrate --experimental-strip-types --disable-warning=ExperimentalWarning \
  -e "import('/app/src/config.ts').then((m) => { m.loadConfig(); }).catch((e) => { console.error('config: ' + e.message); process.exit(1); })"

# Sandbox policy, parsed by the broker's own validator.
policy=./config/sandbox-policy.json
[[ -f "$policy" ]] || policy=./deploy/sandbox/policy.json
check docker run --rm --network none -v "$(realpath "$policy"):/policy.json:ro" --entrypoint node "$image" \
  --experimental-strip-types --disable-warning=ExperimentalWarning \
  -e "import('/app/src/sandbox/policy.ts').then((m) => { m.loadPolicy('/policy.json'); }).catch((e) => { console.error('sandbox policy: ' + e.message); process.exit(1); })"

# Secrets that must exist and be non-empty.
for s in postgres_password database_url sandbox_token egress_key; do
  [[ -s "secrets/$s" ]] || { log "secrets/$s is missing or empty"; fail=1; }
done
if [[ "$fail" == 0 ]]; then log "configuration valid for $image"; else die "configuration invalid"; fi
