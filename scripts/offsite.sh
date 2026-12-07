#!/usr/bin/env bash
# Encrypted backup shipping and automated restore verification. Runs on the host
# as root (systemd timers in deploy/systemd), never inside a container.
#
#   scripts/offsite.sh snapshot   archive the sandbox volumes (workspaces, audit) next to the dumps
#   scripts/offsite.sh ship       encrypt new dumps/archives, write sha256 manifests, copy them to the
#                                 destination, verify the copies, apply retention
#   scripts/offsite.sh verify     fetch the newest encrypted dump back from the destination, decrypt it,
#                                 check its checksum and restore it into a scratch database
#   scripts/offsite.sh run        snapshot + ship + verify (the daily timer)
#
# Destination, from .env (AVRAXE_OFFSITE_REMOTE):
#   /path/on/host        any directory: a second disk, an NFS/SSHFS mount, a USB drive
#   remote:path          an rclone remote (rclone must be installed and configured by the owner)
#   unset                ship is skipped and reported; local backups and verify still run
#
# Encryption: CMS (openssl cms, AES-256) to every recipient certificate. The server's
# own keypair lives in secrets/backup/ (root-only) so verify can decrypt; the owner adds
# their own certificate(s) to config/backup-recipients/*.pem so a copy can be decrypted
# without this server. Losing this server must not mean losing the backups: see
# docs/OPERATIONS.md "Disaster recovery".
set -euo pipefail
cd "$(dirname "$0")/.."
export LOG_TAG=offsite
# shellcheck source=scripts/lib.sh
. scripts/lib.sh
[[ "$(id -u)" == 0 ]] || die "run as root"

envval() { if [[ -f .env ]]; then sed -n "s/^$1=//p" .env | tail -n1; fi; }
BACKUP_DIR="${AVRAXE_BACKUP_DIR:-$(envval AVRAXE_BACKUP_DIR)}"; BACKUP_DIR="${BACKUP_DIR:-/var/backups/avraxe}"
REMOTE="${AVRAXE_OFFSITE_REMOTE:-$(envval AVRAXE_OFFSITE_REMOTE)}"
RETENTION="${AVRAXE_OFFSITE_RETENTION_DAYS:-$(envval AVRAXE_OFFSITE_RETENTION_DAYS)}"; RETENTION="${RETENTION:-30}"
LOCAL_RETENTION="${AVRAXE_BACKUP_RETENTION_DAYS:-$(envval AVRAXE_BACKUP_RETENTION_DAYS)}"; LOCAL_RETENTION="${LOCAL_RETENTION:-14}"
OUT="$BACKUP_DIR/offsite"          # encrypted copies + manifests, staged for shipping
KEYDIR=secrets/backup
STATUS="${AVRAXE_STATUS_DIR:-/var/lib/avraxe}/$PROJECT-offsite.json"
[[ "$RETENTION" =~ ^[0-9]+$ && "$LOCAL_RETENTION" =~ ^[0-9]+$ ]] || die "retention must be whole days"

umask 077
mkdir -p "$OUT" "$(dirname "$STATUS")"
chmod 0700 "$BACKUP_DIR" "$OUT"

ensure_keys() {
  [[ -s "$KEYDIR/server.key" && -s "$KEYDIR/server.crt" ]] && return
  mkdir -p "$KEYDIR" && chmod 0700 "$KEYDIR"
  openssl req -x509 -newkey rsa:4096 -nodes -days 36500 -subj "/CN=avraxe-backup-$(hostname -s)" \
    -keyout "$KEYDIR/server.key" -out "$KEYDIR/server.crt" 2>/dev/null
  chmod 0400 "$KEYDIR/server.key" "$KEYDIR/server.crt"
  log "generated backup encryption keypair in $KEYDIR (keep an offline copy of server.key, or add an owner certificate)"
}

recipients() {
  printf '%s\n' "$KEYDIR/server.crt"
  find config/backup-recipients -maxdepth 1 -name '*.pem' 2>/dev/null | sort
}

# snapshot: tar each sandbox volume through a throwaway, network-less container.
snapshot() {
  local stamp vols v tmp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  vols="$(docker volume ls -q --filter "label=avraxe.sandbox.project=$PROJECT"; docker volume ls -q | grep -xE "${PROJECT}_sandbox_audit" || true)"
  [[ -n "$vols" ]] || { log "no sandbox volumes to snapshot"; return 0; }
  for v in $vols; do
    tmp="$BACKUP_DIR/volume-$v-$stamp.tar.gz.partial"
    docker run --rm --network none --user 0 --read-only -v "$v:/v:ro" -v "$BACKUP_DIR:/out" \
      --entrypoint tar avraxe-sandbox-shell:1 -C /v -czf "/out/$(basename "$tmp")" . \
      || { rm -f "$tmp"; die "snapshot of volume $v failed"; }
    gzip -t "$tmp" && mv "$tmp" "${tmp%.partial}"
  done
  find "$BACKUP_DIR" -maxdepth 1 -name 'volume-*.tar.gz' -mtime "+$LOCAL_RETENTION" -delete
  log "snapshotted $(wc -w <<<"$vols") sandbox volume(s)"
}

# encrypt <plain>: writes $OUT/<name>.cms and $OUT/<name>.sha256 once per file.
encrypt() {
  local plain="$1" name enc
  name="$(basename "$plain")"; enc="$OUT/$name.cms"
  [[ -s "$enc" ]] && return 0
  # shellcheck disable=SC2046
  openssl cms -encrypt -binary -aes256 -stream -outform DER -in "$plain" -out "$enc.partial" $(recipients)
  # Line 1: the plaintext; line 2: the ciphertext. Written before the rename, so a
  # .cms file never exists without its manifest.
  printf '%s  %s\n%s  %s\n' "$(sha256sum < "$plain" | cut -d' ' -f1)" "$name" \
    "$(sha256sum < "$enc.partial" | cut -d' ' -f1)" "$name.cms" > "$OUT/$name.sha256"
  mv "$enc.partial" "$enc"
}

dest_kind() {
  if [[ -z "$REMOTE" ]]; then echo none
  elif [[ "$REMOTE" == /* ]]; then echo dir
  elif [[ "$REMOTE" =~ ^[A-Za-z0-9_-]+: ]]; then echo rclone
  else die "AVRAXE_OFFSITE_REMOTE must be an absolute directory or an rclone remote (name:path)"; fi
}

ship() {
  ensure_keys
  local f n=0 kind
  while IFS= read -r f; do encrypt "$f"; n=$((n + 1)); done < <(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'avraxe-*.dump' -o -name 'volume-*.tar.gz' \) | sort)
  # Encrypted copies of files already pruned locally are pruned too.
  find "$OUT" -maxdepth 1 -type f -mtime "+$LOCAL_RETENTION" -delete
  kind="$(dest_kind)"
  case "$kind" in
    none) log "AVRAXE_OFFSITE_REMOTE not set: $n file(s) encrypted locally, nothing shipped"; return 0 ;;
    dir)
      [[ -d "$REMOTE" ]] || die "destination $REMOTE does not exist (is it mounted?)"
      mkdir -p "$REMOTE/$PROJECT"
      cp -n "$OUT"/*.cms "$OUT"/*.sha256 "$REMOTE/$PROJECT/" 2>/dev/null || true
      # Verify every shipped ciphertext against its manifest.
      ( cd "$REMOTE/$PROJECT" && for m in *.sha256; do tail -n1 "$m"; done | sha256sum --quiet -c - ) || die "shipped copies failed verification"
      find "$REMOTE/$PROJECT" -maxdepth 1 -type f -mtime "+$RETENTION" -delete ;;
    rclone)
      command -v rclone >/dev/null || die "rclone is not installed; install and configure it, or use a directory destination"
      rclone copy --immutable "$OUT" "$REMOTE/$PROJECT"
      rclone check --one-way "$OUT" "$REMOTE/$PROJECT" || die "shipped copies failed verification"
      rclone delete --min-age "${RETENTION}d" "$REMOTE/$PROJECT" ;;
  esac
  log "shipped and verified $n backup file(s) to $kind destination"
}

# verify: the newest encrypted dump must come back, decrypt, match its checksum and restore.
verify() {
  ensure_keys
  local kind src work enc name dump result
  kind="$(dest_kind)"
  work="$(mktemp -d "$BACKUP_DIR/.verify.XXXXXX")"
  trap 'rm -rf "$work"' RETURN
  case "$kind" in
    dir) src="$REMOTE/$PROJECT"; enc="$(find "$src" -maxdepth 1 -name 'avraxe-*.dump.cms' | sort | tail -n1)"
         [[ -n "$enc" ]] || die "no encrypted dump at the destination"; cp "$enc" "${enc%.cms}.sha256" "$work/" ;;
    rclone) enc="$(rclone lsf --files-only --include 'avraxe-*.dump.cms' "$REMOTE/$PROJECT" | sort | tail -n1)"
         [[ -n "$enc" ]] || die "no encrypted dump at the destination"
         rclone copy --include "$enc" --include "${enc%.cms}.sha256" "$REMOTE/$PROJECT" "$work/" ;;
    none) enc="$(find "$OUT" -maxdepth 1 -name 'avraxe-*.dump.cms' | sort | tail -n1)"
         [[ -n "$enc" ]] || die "no encrypted dump yet (run ship first)"; cp "$enc" "${enc%.cms}.sha256" "$work/" ;;
  esac
  name="$(basename "${enc%.cms}")"
  ( cd "$work" && tail -n1 "$name.sha256" | sha256sum --quiet -c - ) || die "ciphertext checksum mismatch for $name"
  openssl cms -decrypt -binary -inform DER -in "$work/$name.cms" -inkey "$KEYDIR/server.key" -recip "$KEYDIR/server.crt" -out "$work/$name"
  ( cd "$work" && head -n1 "$name.sha256" | sha256sum --quiet -c - ) || die "decrypted dump does not match its checksum"
  # Restore into a scratch database through the backup service (its client tools and credentials).
  dump="/backups/$(basename "$work")/$name"
  result="$(compose exec -T backup bash -c \
    "ADMIN_URL=\"postgresql://avraxe:\$(cat /run/secrets/postgres_password)@postgres:5432/postgres\" /scripts/restore-drill.sh '$dump'" | tail -n1)" \
    || die "restore of $name failed"
  printf '{"time":"%s","source":"%s","dump":"%s","result":%s}\n' "$(date -u +%FT%TZ)" "$kind" "$name" "$result" > "$STATUS"
  log "verified: $name came back from the $kind destination, decrypted, matched its checksum and restored ($result)"
}

case "${1:-}" in
  snapshot) snapshot ;;
  ship) ship ;;
  verify) verify ;;
  run) snapshot; ship; verify ;;
  *) die "usage: offsite.sh snapshot|ship|verify|run" ;;
esac
