#!/usr/bin/env bash
# Logical backup of the Avraxe database (custom format, compressed).
#   backup.sh          one backup, then prune
#   backup.sh --loop   repeat every BACKUP_INTERVAL_SECONDS (Compose `backup` service)
# Each dump is written to a temp name and renamed only after pg_dump succeeds,
# so a half-written file is never mistaken for a backup.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:?BACKUP_DIR is required}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
INTERVAL="${BACKUP_INTERVAL_SECONDS:-21600}"

if [[ -n "${POSTGRES_PASSWORD_FILE:-}" && -n "${PGPASSFILE:-}" ]]; then
  umask 077
  printf '*:*:*:%s:%s\n' "${PGUSER:?}" "$(cat "$POSTGRES_PASSWORD_FILE")" > "$PGPASSFILE"
fi

backup_once() {
  mkdir -p "$BACKUP_DIR"
  local stamp target tmp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  target="$BACKUP_DIR/avraxe-$stamp.dump"
  tmp="$target.partial"
  pg_dump --format=custom --compress=6 --no-owner --file="$tmp"
  pg_restore --list "$tmp" > /dev/null   # the archive must at least be readable
  mv "$tmp" "$target"
  find "$BACKUP_DIR" -maxdepth 1 -name 'avraxe-*.dump' -mtime "+$RETENTION_DAYS" -delete
  find "$BACKUP_DIR" -maxdepth 1 -name '*.partial' -mmin +120 -delete
  echo "{\"level\":\"info\",\"message\":\"backup written\",\"file\":\"$target\",\"bytes\":$(stat -c %s "$target")}"
}

if [[ "${1:-}" == "--loop" ]]; then
  while true; do
    backup_once || echo '{"level":"error","message":"backup failed"}'
    sleep "$INTERVAL"
  done
else
  backup_once
fi
