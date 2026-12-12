#!/bin/bash
# entry.sh <server> <enrolment code>: start a virtual display, enrol, then serve.
set -euo pipefail
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
export DISPLAY=:99
for _ in $(seq 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
export AVRAXE_CONNECTOR_HOME=/root/.config/avraxe-connector
node /connector/avraxe-connector.mjs enroll --server "$1" --code "$2" --roots /root,/tmp
exec node /connector/avraxe-connector.mjs run
