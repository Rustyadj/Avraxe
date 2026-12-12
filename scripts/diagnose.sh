#!/usr/bin/env bash
# Print a diagnostics report for one Avraxe project, safe to paste into an issue:
# tokens, keys, passwords and connection strings are redacted. Read-only.
#   sudo scripts/diagnose.sh > avraxe-diagnostics.txt
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
export LOG_TAG=diagnose
# shellcheck source=scripts/lib.sh
. scripts/lib.sh

redact() {
  sed -E -e 's/avx_[A-Za-z0-9_-]{8,}/avx_[REDACTED]/g' \
         -e 's#(postgres(ql)?://[^:/@]+:)[^@]+@#\1[REDACTED]@#g' \
         -e 's/\b[0-9a-f]{40,}\b/[REDACTED-HEX]/g' \
         -e 's/(Bearer|Basic) [A-Za-z0-9._~+\/=-]+/\1 [REDACTED]/g' \
         -e 's/("?[A-Za-z_]*(password|secret|token|key)"?[=:] ?"?)[^",} ]+/\1[REDACTED]/Ig'
}
section() { printf '\n===== %s =====\n' "$*"; }

{
  section "release"
  echo "project=$PROJECT ports=$HOST_PORT,$HOST_PORT_B"
  echo "current=$(cat "$STATE_DIR/current_tag" 2>/dev/null || echo none) previous=$(cat "$STATE_DIR/previous_tag" 2>/dev/null || echo none)"
  echo "running=$(running_tag)"; git log --oneline -1 2>/dev/null
  section "host"
  uname -srm; uptime; df -h / | tail -n1; free -m | sed -n 2p
  docker version --format 'docker {{.Server.Version}}'; docker compose version --short
  section "services"
  compose ps -a --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}'
  section "sandboxes"
  docker ps -a --filter "label=avraxe.sandbox.project=$PROJECT" --format 'table {{.ID}}\t{{.Image}}\t{{.Status}}\t{{.Label "avraxe.sandbox.tenant"}}'
  docker volume ls -q --filter "label=avraxe.sandbox.project=$PROJECT" | wc -l | sed 's/^/workspace volumes: /'
  section "monitor"
  f="${AVRAXE_STATUS_DIR:-/var/lib/avraxe}/$PROJECT-status.json"; [[ -f "$f" ]] && cat "$f" || echo "no monitor status (scripts/monitor.sh)"
  f="${AVRAXE_STATUS_DIR:-/var/lib/avraxe}/$PROJECT-offsite.json"; [[ -f "$f" ]] && cat "$f" || echo "no verified restore yet"
  section "database"
  compose exec -T postgres psql -U avraxe -d avraxe -Atc \
    "SELECT 'migrations: ' || string_agg(version::text, ',' ORDER BY version) FROM schema_migrations;
     SELECT 'tasks: ' || coalesce(string_agg(status || '=' || n, ' '), 'none') FROM (SELECT status, count(*) n FROM tasks GROUP BY 1) t;
     SELECT 'connections: ' || count(*) FROM pg_stat_activity;
     SELECT 'size: ' || pg_size_pretty(pg_database_size('avraxe'));" 2>&1
  section "timers"
  systemctl list-timers 'avraxe-*' --no-pager 2>/dev/null || echo "systemd timers not installed"
  section "traefik route"
  route="$(find / -maxdepth 4 -path '*/dynamic/avraxe.yml' 2>/dev/null | head -n1)"
  if [[ -n "$route" ]]; then grep -E 'rule|url' "$route" || echo "no rule in $route"; else echo "no route installed"; fi
  section "recent logs (errors and warnings)"
  # A quiet stack has no matching lines: grep's "no match" must not become the report's
  # exit status (it made CI's credential check fail intermittently, with no output).
  recent="$(compose logs --no-log-prefix --since 24h 2>/dev/null | { grep -E '"level":"(error|warn)"|Error|ERROR|FATAL' || true; } | tail -n 60)"
  printf '%s\n' "${recent:-none in the last 24h}"
} 2>&1 | redact
