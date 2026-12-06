# Deploying Avraxe next to Sentinel

Avraxe and Sentinel share exactly two things on the VPS: the Docker daemon and the
host's Traefik. Everything else is separate.

| | Sentinel | Avraxe |
|---|---|---|
| Compose project | `sentinel-os` | `avraxe` |
| Database | `sentinel-os-postgres-1` / `hermesos` | `avraxe-postgres-1` / `avraxe`, own volume |
| Host port (loopback) | 3000 | 3100 (`AVRAXE_HOST_PORT`) |
| Traefik file | `/etc/traefik/dynamic/sentinel.yml` | `/etc/traefik/dynamic/avraxe.yml` |
| Router/service names | `sentinel*` | `avraxe*` |

`scripts/deploy.sh` runs only `docker compose -p avraxe …`, refuses a port held by
anything else, and installs the route only after `/readyz` passes. It never reads,
writes or restarts a Sentinel container, file or database.

## First deploy

1. DNS: an A/AAAA record for the Avraxe domain pointing at the VPS.
2. `git clone` this repository to e.g. `/opt/avraxe`, check out the release.
3. Optional: put model/embedding keys in `secrets/model_key` and `secrets/embedding_key`
   (mode 600), and set `AVRAXE_MODEL_URL`, `AVRAXE_MODEL`, `AVRAXE_EMBEDDING_*` in `.env`.
4. `AVRAXE_DOMAIN=<domain> scripts/deploy.sh`
5. `docker compose -p avraxe run --rm migrate bootstrap --tenant "<name>" --owner "<name>"`
   prints the owner token once.

## Operations

- Health: `GET /healthz` (process), `GET /readyz` (database + migrations current).
- Logs: JSON lines, `docker compose -p avraxe logs -f app worker`.
- Upgrades: re-run `deploy.sh`. Migrations are additive and checksummed; an edited
  applied migration stops the deploy instead of rewriting history.
- Worker shutdown: the worker drains for 90 s; Compose waits 120 s before SIGKILL.
  Interrupted work is released (not yet dispatched) or recovered by lease expiry.
- Backups: the `backup` service writes a verified `pg_dump` every 6 h to
  `/var/backups/avraxe`, kept 14 days. **Copies stay on the same host** — an off-host
  destination still has to be chosen. Check restores with
  `ADMIN_URL=… BACKUP_DIR=/var/backups/avraxe scripts/restore-drill.sh`.

## Risks to know before the first deploy

- Traefik reads every file in its dynamic directory. A malformed `avraxe.yml` could
  disturb routing for the whole host, Sentinel included. `deploy.sh` renders and
  YAML-parses the file before moving it into place atomically. Check
  `docker logs traefik` (or the host service) right after the first deploy.
- The `letsencrypt` resolver and `websecure` entrypoint names are assumed to match
  Sentinel's Traefik. Verify them in the host's static Traefik configuration.
