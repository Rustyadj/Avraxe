#!/usr/bin/env bash
# Put a previous Avraxe release back.
#
#   scripts/rollback.sh                      previous release (from .deploy/previous_tag)
#   scripts/rollback.sh --to <tag>           a specific built release
#   scripts/rollback.sh --restore <dump>     also replace the database with a backup
#                                            (a dump name in the backup directory)
#
# Code-only rollback is the normal case: migrations are additive, so older code
# runs on a newer schema. --restore is for when the data itself must go back; it
# takes a fresh backup of the current database first, so it can be undone.
set -euo pipefail
cd "$(dirname "$0")/.."
export LOG_TAG=rollback
# shellcheck source=scripts/lib.sh
. scripts/lib.sh

target="" restore=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --to) target="${2:?--to needs a tag}"; shift 2 ;;
    --restore) restore="${2:?--restore needs a dump name}"; shift 2 ;;
    *) die "unknown argument $1" ;;
  esac
done
current="$(running_tag)"
[[ -n "$target" ]] || target="$(cat "$STATE_DIR/previous_tag" 2>/dev/null || true)"
[[ -n "$target" ]] || die "no previous release recorded; pass --to <tag>"
[[ "$target" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid tag $target"
docker image inspect "avraxe-os:$target" >/dev/null 2>&1 || die "image avraxe-os:$target is not on this host"

if [[ -n "$restore" ]]; then
  restore="$(basename "$restore")"
  [[ "$restore" =~ ^avraxe-[0-9TZ]+\.dump$ ]] || die "invalid dump name $restore"
  compose exec -T backup test -f "/backups/$restore" || die "dump /backups/$restore not found"
  safety="$(backup_now)" || die "safety backup failed; nothing changed"
  log "safety backup of the current database: $safety"
  compose stop app app-b worker
  # Connect to the maintenance database, recreate avraxe, restore into it.
  # shellcheck disable=SC2016 # $1 is expanded by the inner shell, passed as an argument
  compose exec -T backup bash -c '
    set -euo pipefail
    psql -v ON_ERROR_STOP=1 -d postgres -qc "DROP DATABASE IF EXISTS avraxe WITH (FORCE)" -c "CREATE DATABASE avraxe"
    pg_restore --no-owner --exit-on-error --dbname=avraxe "/backups/$1"
  ' _ "$restore"
  log "database restored from $restore"
fi

AVRAXE_IMAGE_TAG="$target" compose up -d --no-deps sandbox-egress sandbox-broker
if ! { roll "$target" && wait_ready 60; }; then die "release $target did not become ready"; fi
record_state "$target" "$current"
pin_images "$target" "$current"
log "release $target is serving on 127.0.0.1:$HOST_PORT${current:+ (was $current)}"
