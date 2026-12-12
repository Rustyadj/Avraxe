#!/usr/bin/env bash
# Health monitor and self-healing for one Avraxe project. Run every minute by
# deploy/systemd/avraxe-monitor.timer; safe to run by hand at any time.
#
# Checks: API readiness on both replicas, container health of every service,
# a worker LISTEN connection in Postgres, stuck tasks (expired leases), the
# sandbox broker, host CPU load / memory / disk, and backup freshness (local
# dump and last verified restore).
#
# Writes $AVRAXE_STATUS_DIR/<project>-status.json (default /var/lib/avraxe) and
# exits 0 ok, 1 warning, 2 critical. With AVRAXE_ALERT_WEBHOOK set, POSTs the
# status JSON when the state changes (ok → warning/critical and back).
#
# Self-healing (only for a stack that deploy.sh started, i.e. .deploy/current_tag exists):
#   * a service that is missing or exited is started again on the recorded release
#     (covers a host reboot where Docker did not bring the stack back)
#   * a service unhealthy for 3 consecutive runs is restarted
# It never deploys, migrates, rolls back or touches anything outside this project.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2
export LOG_TAG=monitor
# shellcheck source=scripts/lib.sh
. scripts/lib.sh

envval() { if [[ -f .env ]]; then sed -n "s/^$1=//p" .env | tail -n1; fi; }
setting() { local v="${!1:-}"; [[ -n "$v" ]] || v="$(envval "$1")"; printf '%s' "${v:-$2}"; }
STATUS_DIR="${AVRAXE_STATUS_DIR:-/var/lib/avraxe}"
STATUS="$STATUS_DIR/$PROJECT-status.json"
STREAK="$STATUS_DIR/$PROJECT-unhealthy"
DISK_WARN="$(setting AVRAXE_MONITOR_DISK_WARN 85)"; DISK_CRIT="$(setting AVRAXE_MONITOR_DISK_CRIT 93)"
MEM_WARN="$(setting AVRAXE_MONITOR_MEM_WARN 90)"
BACKUP_MAX_AGE_H="$(setting AVRAXE_MONITOR_BACKUP_MAX_AGE_HOURS 8)"
BACKUP_DIR="$(setting AVRAXE_BACKUP_DIR /var/backups/avraxe)"
WEBHOOK="$(setting AVRAXE_ALERT_WEBHOOK '')"
HEAL="${AVRAXE_MONITOR_HEAL:-1}"
mkdir -p "$STATUS_DIR" "$STREAK"

level=0; checks=()
add() { # add <name> <ok|warn|crit> <detail>
  local name="$1" state="$2" detail="${3//\"/\'}"
  checks+=("{\"name\":\"$name\",\"state\":\"$state\",\"detail\":\"$detail\"}")
  case "$state" in warn) ((level < 1)) && level=1 ;; crit) level=2 ;; esac
}
psql_q() { compose exec -T postgres psql -U avraxe -d avraxe -Atc "$1" 2>/dev/null; }
deployed_tag="$(cat "$STATE_DIR/current_tag" 2>/dev/null || true)"
healed=()

# 1. Containers.
# Dependency order: database and support services before the API and worker.
for s in "${SUPPORT_SERVICES[@]}" "${API_SERVICES[@]}" worker; do
  h="$(health "$s")"
  case "$h" in
    healthy|running) add "service:$s" ok "$h"; rm -f "$STREAK/$s" ;;
    starting) add "service:$s" warn starting ;;
    missing|exited|dead|created)
      add "service:$s" crit "$h"
      if [[ "$HEAL" == 1 && -n "$deployed_tag" ]]; then
        AVRAXE_IMAGE_TAG="$deployed_tag" compose up -d --no-deps "$s" >/dev/null 2>&1 && healed+=("started $s")
      fi ;;
    *) # unhealthy, restarting
      n=$(( $(cat "$STREAK/$s" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STREAK/$s"
      add "service:$s" crit "$h (x$n)"
      if [[ "$HEAL" == 1 && -n "$deployed_tag" && "$n" -ge 3 ]]; then
        compose restart "$s" >/dev/null 2>&1 && healed+=("restarted $s") && rm -f "$STREAK/$s"
      fi ;;
  esac
done

# 2. API readiness, per replica.
for port in "$HOST_PORT" "$HOST_PORT_B"; do
  if body="$(curl -fsS --noproxy '*' -m 5 "http://127.0.0.1:$port/readyz" 2>&1)"; then add "readyz:$port" ok "ready"
  else add "readyz:$port" crit "${body:0:120}"; fi
done

# 3. Worker and queue, from the database's point of view.
listeners="$(psql_q "SELECT count(*) FROM pg_stat_activity WHERE datname = 'avraxe' AND query ILIKE 'LISTEN %'")"
if [[ "$listeners" =~ ^[0-9]+$ && "$listeners" -ge 1 ]]; then add worker-listen ok "$listeners listener(s)"
else add worker-listen crit "no worker is listening for tasks (${listeners:-db unreachable})"; fi
stuck="$(psql_q "SELECT count(*) FROM tasks WHERE status = 'running' AND lease_expires_at < now() - interval '5 minutes'")"
if [[ "$stuck" == 0 ]]; then add tasks-stuck ok 0
elif [[ "$stuck" =~ ^[0-9]+$ ]]; then add tasks-stuck warn "$stuck running task(s) with leases expired over 5 min"
else add tasks-stuck warn "unknown"; fi
conns="$(psql_q "SELECT count(*) || '/' || current_setting('max_connections') FROM pg_stat_activity")"
add db-connections ok "${conns:-unknown}"

# 4a. Sandbox images and release pins. An installed profile whose image is gone (e.g.
# removed by host-wide pruning) is rebuilt from this checkout, which is the deployed
# release; one build at a time, at low priority. Pins are refreshed every run.
if [[ -n "$deployed_tag" && "$HEAL" == 1 ]]; then
  profiles="$(cat "$STATE_DIR/sandbox_profiles" 2>/dev/null || echo shell)"
  missing=()
  for p in $profiles; do docker image inspect "avraxe-sandbox-$p:1" >/dev/null 2>&1 || missing+=("$p"); done
  if ((${#missing[@]})); then
    exec 9>"$STATUS_DIR/$PROJECT-image-build.lock"
    if flock -n 9; then
      for p in "${missing[@]}"; do
        if build_sandbox_profile "$p"; then healed+=("rebuilt sandbox image $p"); else add "image:sandbox-$p" crit "missing; rebuild failed"; fi
      done
    else add sandbox-images warn "rebuild in progress: ${missing[*]}"; fi
    exec 9>&-
  else add sandbox-images ok "$(paste -sd" " <<<"$profiles")"; fi
  pin_images "$deployed_tag" "$(cat "$STATE_DIR/previous_tag" 2>/dev/null || true)"
  prev="$(cat "$STATE_DIR/previous_tag" 2>/dev/null || true)"
  if [[ -n "$prev" ]] && ! docker image inspect "avraxe-os:$prev" >/dev/null 2>&1; then
    add rollback-image warn "avraxe-os:$prev missing: rollback needs it rebuilt"
  fi
fi

# 4. Sandbox broker (from inside its network: the broker has no published port).
if compose exec -T sandbox-broker node -e "fetch('http://127.0.0.1:8700/healthz').then(r=>r.json()).then(j=>{console.log(JSON.stringify(j));process.exit(j.ok?0:1)},()=>process.exit(1))" >/dev/null 2>&1
then add sandbox-broker ok healthy; else add sandbox-broker crit "broker health check failed"; fi

# 5. Host resources.
disk="$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}')"
if ((disk >= DISK_CRIT)); then add disk crit "${disk}% used"; elif ((disk >= DISK_WARN)); then add disk warn "${disk}% used"; else add disk ok "${disk}% used"; fi
mem="$(awk '/MemTotal/ {t=$2} /MemAvailable/ {a=$2} END {printf "%d", (t-a)*100/t}' /proc/meminfo)"
if ((mem >= MEM_WARN)); then add memory warn "${mem}% used"; else add memory ok "${mem}% used"; fi
read -r load1 _ < /proc/loadavg; cpus="$(nproc)"
if awk -v l="$load1" -v c="$cpus" 'BEGIN {exit !(l > c * 2)}'; then add cpu-load warn "load $load1 on $cpus cpus"; else add cpu-load ok "load $load1 on $cpus cpus"; fi
mapfile -t ids < <(compose ps -q 2>/dev/null)
stats="$( ((${#ids[@]})) && docker stats --no-stream --format '{{.Name}}={{.CPUPerc}},{{.MemPerc}}' "${ids[@]}" 2>/dev/null | sed "s/^$PROJECT-//" | paste -sd' ' -)"
add containers ok "${stats:-none}"

# 6. Backups.
newest="$(find "$BACKUP_DIR" -maxdepth 1 -name 'avraxe-*.dump' -printf '%T@\n' 2>/dev/null | sort -rn | head -n1)"
if [[ -z "$newest" ]]; then add backup crit "no backup in $BACKUP_DIR"
else
  age_h=$(( ( $(date +%s) - ${newest%.*} ) / 3600 ))
  if ((age_h > BACKUP_MAX_AGE_H)); then add backup crit "newest dump is ${age_h}h old"; else add backup ok "newest dump ${age_h}h old"; fi
fi
verified="$STATUS_DIR/$PROJECT-offsite.json"
if [[ -f "$verified" ]]; then
  vage_h=$(( ( $(date +%s) - $(stat -c %Y "$verified") ) / 3600 ))
  if ((vage_h > 48)); then add restore-verified warn "last verified restore ${vage_h}h ago"; else add restore-verified ok "last verified restore ${vage_h}h ago"; fi
else add restore-verified warn "no verified restore yet (scripts/offsite.sh verify)"; fi

names=(ok warning critical); state="${names[$level]}"
previous="$(sed -n 's/.*"state":"\([a-z]*\)".*/\1/p' "$STATUS" 2>/dev/null | head -n1)"
json="$(printf '{"state":"%s","project":"%s","release":"%s","time":"%s","healed":[%s],"checks":[%s]}' \
  "$state" "$PROJECT" "${deployed_tag:-none}" "$(date -u +%FT%TZ)" \
  "$( ((${#healed[@]})) && printf '"%s",' "${healed[@]}" | sed 's/,$//')" "$(IFS=,; echo "${checks[*]}")")"
printf '%s\n' "$json" > "$STATUS.tmp" && mv "$STATUS.tmp" "$STATUS"
if [[ -n "$WEBHOOK" && "$state" != "${previous:-ok}" ]]; then
  curl -fsS -m 10 -H 'Content-Type: application/json' --data-binary @"$STATUS" "$WEBHOOK" >/dev/null 2>&1 || log "alert webhook failed"
fi
if [[ "$state" != ok || ${#healed[@]} -gt 0 ]]; then
  log "$state: $(printf '%s\n' "${checks[@]}" | grep -v '"state":"ok"' | sed 's/.*"name":"\([^"]*\)".*"detail":"\([^"]*\)".*/\1 (\2)/' | paste -sd';' -)${healed:+ healed: ${healed[*]}}"
fi
exit "$level"
