#!/usr/bin/env bash
# Install the monitor and backup timers for the production project. Idempotent.
#   sudo scripts/install-ops.sh            install and start
#   sudo scripts/install-ops.sh --remove   stop and remove
set -euo pipefail
cd "$(dirname "$0")/.."
export LOG_TAG=install-ops
# shellcheck source=scripts/lib.sh
. scripts/lib.sh
[[ "$(id -u)" == 0 ]] || die "run as root"
[[ "$PROJECT" == avraxe ]] || die "timers are for the production project only (AVRAXE_PROJECT=avraxe)"
dir="$(pwd -P)"
units=(avraxe-monitor.service avraxe-monitor.timer avraxe-offsite.service avraxe-offsite.timer)
if [[ "${1:-}" == --remove ]]; then
  systemctl disable --now avraxe-monitor.timer avraxe-offsite.timer 2>/dev/null || true
  for u in "${units[@]}"; do rm -f "/etc/systemd/system/$u"; done
  systemctl daemon-reload; log "removed"; exit 0
fi
for u in "${units[@]}"; do
  sed "s#__AVRAXE_DIR__#$dir#g" "deploy/systemd/$u" > "/etc/systemd/system/.$u.tmp"
  mv "/etc/systemd/system/.$u.tmp" "/etc/systemd/system/$u"
done
mkdir -p /var/lib/avraxe && chmod 0700 /var/lib/avraxe
systemctl daemon-reload
systemctl enable --now avraxe-monitor.timer avraxe-offsite.timer
log "installed: $(systemctl list-timers 'avraxe-*' --no-pager --no-legend | awk '{print $NF}' | paste -sd' ' -)"
