# Operating Avraxe

Everything below runs on the host as root from the checkout (`/opt/avraxe` in
production) and touches only Compose project `avraxe`. Deployment itself is in
[DEPLOYMENT.md](DEPLOYMENT.md); the execution sandbox contract is in
[EXECUTION_INFRA_API.md](EXECUTION_INFRA_API.md).

## Services

| Service | Role | Limits | Restart |
|---|---|---|---|
| `postgres` | database, internal `data` network only | 2 CPU, 2 GB | unless-stopped |
| `app`, `app-b` | API replicas on 127.0.0.1:3100 / :3101 | 1 CPU, 512 MB each | unless-stopped, healthcheck `/readyz` |
| `worker` | durable task worker (LISTEN + lease recovery) | 1 CPU, 512 MB | unless-stopped |
| `sandbox-broker` | sole Docker-socket holder; builds sandboxes | 0.5 CPU, 256 MB | unless-stopped, healthcheck |
| `sandbox-egress` | outbound proxy for sandboxes, Unix socket only | 0.5 CPU, 256 MB | unless-stopped, healthcheck |
| `backup` | verified `pg_dump` every 6 h, kept 14 days | 0.5 CPU, 256 MB | unless-stopped |

All containers: read-only root filesystem, all capabilities dropped,
`no-new-privileges`, json-file logs capped at 5 × 20 MB. Postgres: `max_connections=100`,
idle-in-transaction sessions ended after 60 s, slow statements (> 2 s) and lock waits
logged. Each Avraxe process pools at most 10 connections with a 30 s statement timeout.

## Install the timers (once)

```
scripts/install-ops.sh          # avraxe-monitor.timer (every minute), avraxe-offsite.timer (daily 03:40 UTC)
scripts/install-ops.sh --remove
```

## Monitoring and self-healing

`scripts/monitor.sh` (every minute) checks every service's container health, `/readyz`
on both replicas, a worker `LISTEN` connection in `pg_stat_activity`, tasks whose
leases expired more than 5 min ago, database connections, the sandbox broker, host
disk / memory / load, per-container CPU and memory, the age of the newest dump and
of the last verified restore. Result: `/var/lib/avraxe/avraxe-status.json`, exit code
0 / 1 (warning) / 2 (critical), and a journal line when not ok
(`journalctl -u avraxe-monitor`).

Self-healing, only for a stack `deploy.sh` started: a missing or exited service is
started again on the recorded release, in dependency order (this is what brings the
stack back if Docker does not after a reboot); a service unhealthy three runs in a
row is restarted. It never deploys, migrates or rolls back.

Alerts: set `AVRAXE_ALERT_WEBHOOK=<url>` in `.env`; the status JSON is POSTed when
the state changes. Thresholds: `AVRAXE_MONITOR_DISK_WARN` (85), `_DISK_CRIT` (93),
`_MEM_WARN` (90), `_BACKUP_MAX_AGE_HOURS` (8).

## Backups

| What | Where | How often | Kept |
|---|---|---|---|
| Database (`pg_dump -Fc`, verified readable) — tenants, principals, agent memory, threads, tasks, operation state, evidence | `/var/backups/avraxe/avraxe-*.dump` | 6 h + before every deploy | 14 days |
| Sandbox workspaces and audit logs (tar.gz per volume) | `/var/backups/avraxe/volume-*.tar.gz` | daily | 14 days |
| Encrypted copies + sha256 manifests | `/var/backups/avraxe/offsite/`, then `AVRAXE_OFFSITE_REMOTE` | daily | `AVRAXE_OFFSITE_RETENTION_DAYS` (30) at the destination |

`scripts/offsite.sh run` (daily timer): snapshot volumes → encrypt each new file with
`openssl cms` (AES-256) to every recipient certificate → write a manifest (plaintext and
ciphertext sha256) → copy to the destination and verify the copies → apply retention →
**fetch the newest encrypted dump back, decrypt it, check both checksums and restore it
into a scratch database** (`restore-drill.sh`). The result is in
`/var/lib/avraxe/avraxe-offsite.json`; the monitor warns when it is older than 48 h.

Destination (`AVRAXE_OFFSITE_REMOTE` in `.env`):

- an absolute directory: a second disk or a mounted network share, or
- an rclone remote `name:path` (S3, B2, SFTP, Google Drive…) once `rclone` is
  installed and configured by the owner.

Unset, everything is still encrypted and restore-verified locally, but **the copies
stay on this host**.

Keys: `secrets/backup/server.key` (root-only) decrypts everything and is needed for
the automated restore test. To be able to recover without this server, add your own
certificate as an extra recipient (copies made after that can be decrypted with your key alone):

```
openssl req -x509 -newkey rsa:4096 -days 3650 -subj "/CN=avraxe-owner" -keyout owner.key -out owner.pem   # on your own machine
cp owner.pem /opt/avraxe/config/backup-recipients/owner.pem                                                 # on the server
```

Keep `owner.key` offline (password manager or hardware). Or keep an offline copy of `server.key`.

## Disaster recovery

| Situation | Action |
|---|---|
| A release misbehaves | `scripts/rollback.sh` (code only), see DEPLOYMENT.md |
| A migration or bad write damaged data | `scripts/rollback.sh --restore <dump>`; the pre-deploy dump is in `.deploy/predeploy_backup` |
| A container keeps crashing | `scripts/diagnose.sh` (redacted, safe to share), `docker compose -p avraxe logs --tail 200 <service>` |
| Owner token lost | `docker compose -p avraxe run --rm --no-deps migrate recover-owner --tenant <uuid> --revoke-existing` prints a new owner token once and revokes the old ones. Tenant id: `docker compose -p avraxe exec postgres psql -U avraxe -Atc 'select id, name from tenants'` |
| Token leaked | Owner: `POST /api/principals/<id>/revoke`; or `recover-owner --revoke-existing` for an owner |
| Server lost | See below |

Rebuilding on a new host:

1. Install Docker, clone the repository to `/opt/avraxe`, check out the release (`.deploy/current_tag` on the old host, or the latest `main`).
2. `scripts/deploy.sh` (creates new secrets and an empty database).
3. Fetch the newest `avraxe-*.dump.cms` and its `.sha256` from the destination. Decrypt with a key that was a recipient:
   `openssl cms -decrypt -binary -inform DER -in X.dump.cms -inkey owner.key -recip owner.pem -out X.dump`
   and check `sha256sum X.dump` against the first line of `X.dump.sha256`.
4. Copy `X.dump` into the backup directory and run `scripts/rollback.sh --to <tag> --restore X.dump`.
5. Workspaces, optional: decrypt `volume-*.tar.gz.cms` the same way and untar into the matching volume.
6. Owner tokens survive in the database; re-add provider keys to `secrets/`, redeploy, then re-point DNS.

## Graceful shutdown and zero-downtime deploys

On SIGTERM an API replica reports `/readyz` 503 for `AVRAXE_DRAIN_MS` (5 s), still
serving, so Traefik's 2 s health check takes it out of rotation; then it stops
accepting and finishes in-flight requests (Compose waits 75 s). `deploy.sh` replaces
`app`, waits until it is healthy, then `app-b`, then the worker (90 s drain, 120 s
grace). Traefik balances over both replicas and retries connection failures.
Measured on staging through Traefik: 0 failed of 6316 requests during a deploy.

## Server restart

Containers use `unless-stopped`, so Docker restarts them at boot; if it does not
(or something stopped them), the monitor timer (from 90 s after boot) starts them on
the recorded release. Live sandboxes are adopted by the restarted broker if they
survived; otherwise agents open a new session and find their workspace intact.
