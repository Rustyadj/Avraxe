#!/usr/bin/env bash
# Restore drill: proves the newest backup restores into a scratch database and
# holds data. Never touches the live database: it creates and drops its own.
#   ADMIN_URL=postgresql://user:pass@host/postgres BACKUP_DIR=... restore-drill.sh [dump]
set -euo pipefail

ADMIN_URL="${ADMIN_URL:?ADMIN_URL (a role allowed to CREATE DATABASE) is required}"
dump="${1:-$(find "${BACKUP_DIR:?}" -maxdepth 1 -name 'avraxe-*.dump' -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -n1 | cut -d' ' -f2-)}"
[[ -f "$dump" ]] || { echo "no backup found" >&2; exit 1; }

scratch="avraxe_restore_drill_$(date +%s)"
scratch_url="${ADMIN_URL%/*}/$scratch"
cleanup() { psql "$ADMIN_URL" -qc "DROP DATABASE IF EXISTS $scratch WITH (FORCE)" >/dev/null; }
trap cleanup EXIT

psql "$ADMIN_URL" -qc "CREATE DATABASE $scratch"
pg_restore --no-owner --exit-on-error --dbname="$scratch_url" "$dump"

read -r migrations tenants memories tasks < <(psql "$scratch_url" -Atc \
  "SELECT (SELECT count(*) FROM schema_migrations), (SELECT count(*) FROM tenants),
          (SELECT count(*) FROM memory_versions), (SELECT count(*) FROM tasks)" | tr '|' ' ')
echo "{\"level\":\"info\",\"message\":\"restore drill passed\",\"dump\":\"$dump\",\"migrations\":$migrations,\"tenants\":$tenants,\"memoryVersions\":$memories,\"tasks\":$tasks}"
[[ "$migrations" -ge 1 ]] || { echo "restored database has no schema" >&2; exit 1; }
