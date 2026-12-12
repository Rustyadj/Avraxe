#!/usr/bin/env bash
# Install the Avraxe desktop connector for the current Linux user and enrol this computer.
#   ./install-linux.sh --server https://avraxe.example --code avxd_... [--allow screen,input] [--roots ~/work]
#   ./install-linux.sh --uninstall          stop, remove the service and program (keeps the device key)
#   ./install-linux.sh ... --no-service     enrol only; start with: avraxe-connector run
# Runs as a systemd user service inside your graphical session (it needs your display).
# Emergency stop at any time: avraxe-connector disconnect
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
share="${XDG_DATA_HOME:-$HOME/.local/share}/avraxe-connector"
bin="$HOME/.local/bin"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
service=1; uninstall=0; pass=()
while (($#)); do
  case "$1" in
    --no-service) service=0; shift ;;
    --uninstall) uninstall=1; shift ;;
    --server|--code|--allow|--roots) pass+=("$1" "${2:?$1 needs a value}"); shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[[ $EUID -ne 0 ]] || { echo "Run as the desktop user, not root." >&2; exit 2; }

if ((uninstall)); then
  systemctl --user disable --now avraxe-connector.service 2>/dev/null || true
  rm -f "$unit_dir/avraxe-connector.service" "$bin/avraxe-connector"; rm -rf "$share"
  systemctl --user daemon-reload 2>/dev/null || true
  echo "Removed. The device key and config remain in ${XDG_CONFIG_HOME:-$HOME/.config}/avraxe-connector (delete it to forget this device; revoke it on the server too)."
  exit 0
fi

node_bin="$(command -v node || true)"
[[ -n "$node_bin" ]] || { echo "Node.js 22+ is required (e.g. https://nodejs.org or your package manager)." >&2; exit 1; }
major="$("$node_bin" -p 'process.versions.node.split(".")[0]')"
((major >= 22)) || { echo "Node.js 22+ is required (found $("$node_bin" --version))." >&2; exit 1; }

src="$here/avraxe-connector.mjs"
if [[ ! -f "$src" ]]; then
  server=""; for ((i = 0; i < ${#pass[@]}; i++)); do [[ "${pass[$i]}" == --server ]] && server="${pass[$((i + 1))]}"; done
  [[ -n "$server" ]] || { echo "avraxe-connector.mjs not found next to this script; pass --server to download it." >&2; exit 1; }
  src="$(mktemp)"; curl -fsSL "${server%/}/connector/avraxe-connector.mjs" -o "$src"
fi
install -d -m 0755 "$share" "$bin"
install -m 0755 "$src" "$share/avraxe-connector.mjs"
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$node_bin" "$share/avraxe-connector.mjs" > "$bin/avraxe-connector"
chmod 0755 "$bin/avraxe-connector"

# Tools the connector drives; report what is missing, install nothing behind your back.
session="${XDG_SESSION_TYPE:-x11}"
want=(xdg-open); if [[ "$session" == wayland ]]; then want+=(grim ydotool wl-copy); else want+=(xdotool import xclip); fi
missing=(); for t in "${want[@]}"; do command -v "$t" >/dev/null || missing+=("$t"); done
((${#missing[@]} == 0)) || echo "Optional tools missing for a $session session: ${missing[*]} (Debian/Ubuntu: sudo apt install xdotool imagemagick xclip — or grim ydotool wl-clipboard on Wayland)."

if ((${#pass[@]})); then "$bin/avraxe-connector" enroll "${pass[@]}"; fi

if ((service)); then
  install -d -m 0755 "$unit_dir"
  cat > "$unit_dir/avraxe-connector.service" <<UNIT
[Unit]
Description=Avraxe desktop connector
After=graphical-session.target network-online.target
PartOf=graphical-session.target

[Service]
ExecStart=$node_bin $share/avraxe-connector.mjs run
Restart=on-failure
RestartSec=5
# 3 = disabled by the owner (disconnect / revoked), 4 = credentials rejected: stay stopped.
RestartPreventExitStatus=3 4
NoNewPrivileges=yes

[Install]
WantedBy=graphical-session.target default.target
UNIT
  systemctl --user import-environment DISPLAY XAUTHORITY WAYLAND_DISPLAY XDG_SESSION_TYPE XDG_RUNTIME_DIR 2>/dev/null || true
  systemctl --user daemon-reload
  systemctl --user enable --now avraxe-connector.service
  echo "Running as a user service: systemctl --user status avraxe-connector"
fi
echo "Emergency stop: avraxe-connector disconnect    (re-allow: avraxe-connector enable)"
