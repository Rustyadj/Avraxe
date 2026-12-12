#!/usr/bin/env bash
# gVisor (runsc) for Avraxe sandboxes: install, verify, switch, remove. Host-level change,
# so every mutating step needs AVRAXE_OWNER_APPROVED=1 (an owner decision; see BUILD_STATE.md).
#
#   scripts/gvisor.sh status                      what is installed and what the broker uses
#   AVRAXE_OWNER_APPROVED=1 scripts/gvisor.sh install   download (sha512-verified), register runtime, reload dockerd
#   scripts/gvisor.sh verify                      run the sandbox shell image under runsc and check isolation
#   AVRAXE_OWNER_APPROVED=1 scripts/gvisor.sh enable    AVRAXE_SANDBOX_RUNTIME=runsc in .env, recreate the broker only
#   AVRAXE_OWNER_APPROVED=1 scripts/gvisor.sh disable   back to runc (rollback), recreate the broker only
#   AVRAXE_OWNER_APPROVED=1 scripts/gvisor.sh remove    unregister the runtime, reload dockerd, delete binaries
#
# Docker re-reads "runtimes" from daemon.json on SIGHUP (`systemctl reload docker`), which does
# not restart containers, so Sentinel and other stacks keep running. The script refuses to
# restart dockerd; if a reload does not pick the runtime up, it stops and says so.
set -euo pipefail
cd "$(dirname "$0")/.."
export LOG_TAG=gvisor
# shellcheck source=scripts/lib.sh
. scripts/lib.sh
DAEMON_JSON=/etc/docker/daemon.json
BIN=/usr/local/bin

approved() { [[ "${AVRAXE_OWNER_APPROVED:-0}" == 1 ]] || die "host change: re-run with AVRAXE_OWNER_APPROVED=1 once the owner has approved it"; }
has_runtime() { grep -q '"runsc"' <<<"$(docker info --format '{{json .Runtimes}}')"; }
reload_docker() {
  systemctl reload docker || die "systemctl reload docker failed; not restarting dockerd (that would restart every container)"
  for _ in $(seq 20); do docker info >/dev/null 2>&1 && return 0; sleep 0.5; done
  die "dockerd did not answer after reload"
}
set_env() { # set_env KEY VALUE in .env (created if missing)
  touch .env
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}
recreate_broker() {
  local tag; tag="$(cat "$STATE_DIR/current_tag" 2>/dev/null)" || die "no deployed release recorded"
  AVRAXE_IMAGE_TAG="$tag" compose up -d --no-deps --force-recreate sandbox-broker
  wait_healthy 30 sandbox-broker || die "broker not healthy; run: scripts/gvisor.sh disable"
}

case "${1:-status}" in
  status)
    log "runsc binary: $(command -v runsc || echo none) $(runsc --version 2>/dev/null | head -n1)"
    log "docker runtime registered: $(has_runtime && echo yes || echo no)"
    log "broker runtime (.env AVRAXE_SANDBOX_RUNTIME): $(sed -n 's/^AVRAXE_SANDBOX_RUNTIME=//p' .env 2>/dev/null || true)"
    ;;
  install)
    approved
    command -v runsc >/dev/null || {
      tmp="$(mktemp -d)"; arch="$(uname -m)"
      url="https://storage.googleapis.com/gvisor/releases/release/latest/$arch"
      curl -fsSL -o "$tmp/runsc" "$url/runsc" && curl -fsSL -o "$tmp/runsc.sha512" "$url/runsc.sha512"
      curl -fsSL -o "$tmp/containerd-shim-runsc-v1" "$url/containerd-shim-runsc-v1" && curl -fsSL -o "$tmp/containerd-shim-runsc-v1.sha512" "$url/containerd-shim-runsc-v1.sha512"
      (cd "$tmp" && sha512sum -c runsc.sha512 containerd-shim-runsc-v1.sha512) || die "checksum mismatch; nothing installed"
      install -m 0755 "$tmp/runsc" "$tmp/containerd-shim-runsc-v1" "$BIN/"; rm -rf "$tmp"
    }
    [[ -f "$DAEMON_JSON" ]] && cp -a "$DAEMON_JSON" "$DAEMON_JSON.avraxe-pre-gvisor"
    runsc install
    reload_docker
    has_runtime || die "runtime not visible after reload; restore $DAEMON_JSON.avraxe-pre-gvisor and reload, or schedule a restart window"
    log "runsc registered; next: scripts/gvisor.sh verify"
    ;;
  verify)
    has_runtime || die "runsc is not registered"
    probe="$(docker run --rm --runtime=runsc --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
      --user 10002:10002 avraxe-sandbox-shell:1 sh -c 'dmesg 2>/dev/null | head -n1; id -u; cat /proc/version')" || die "container failed under runsc"
    grep -qi gvisor <<<"$probe" || die "not running under gVisor: $probe"
    grep -qx 10002 <<<"$probe" || die "unexpected uid: $probe"
    log "verified: sandbox image runs under gVisor as uid 10002 with no network"
    ;;
  enable) approved; has_runtime || die "install first"; set_env AVRAXE_SANDBOX_RUNTIME runsc; recreate_broker; log "broker now starts sandboxes under runsc" ;;
  disable) approved; set_env AVRAXE_SANDBOX_RUNTIME ""; recreate_broker; log "broker back on Docker's default runtime" ;;
  remove)
    approved
    grep -q '^AVRAXE_SANDBOX_RUNTIME=runsc' .env 2>/dev/null && die "broker still uses runsc; run disable first"
    command -v runsc >/dev/null && runsc uninstall || true
    reload_docker
    rm -f "$BIN/runsc" "$BIN/containerd-shim-runsc-v1"
    log "runsc removed"
    ;;
  *) die "usage: scripts/gvisor.sh status|install|verify|enable|disable|remove" ;;
esac
