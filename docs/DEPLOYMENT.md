# Deploying Avraxe next to Sentinel

Avraxe and Sentinel share exactly two things on the VPS: the Docker daemon and the
host's Traefik. Everything else is separate.

| | Sentinel | Avraxe |
|---|---|---|
| Compose project | `sentinel-os` | `avraxe` (`AVRAXE_PROJECT`, only `avraxe-<suffix>` allowed) |
| Database | `sentinel-os-postgres-1` / `hermesos` | `avraxe-postgres-1` / `avraxe`, own volume, internal network |
| Host ports (loopback) | Sentinel's own | 3100 and 3101, one per API replica (`AVRAXE_HOST_PORT`, `AVRAXE_HOST_PORT_B`) |
| Sandboxes | — | containers and volumes labelled `avraxe.sandbox.project=avraxe`, no network |
| Traefik file | `sentinel.yml` | `avraxe.yml`, same directory |
| Router/service names | `sentinel*` | `avraxe*` |

`scripts/deploy.sh` runs only `docker compose -p avraxe …`, refuses a port held by
anything else, and installs the route only when `AVRAXE_DOMAIN` is set and `/readyz`
passes. It never reads, writes or restarts a Sentinel container, file or database.

## Secrets

The image runs as uid/gid **10001**, which must not belong to any host account
(`deploy.sh` refuses otherwise; rebuild with `--build-arg AVRAXE_UID=<unused>` if it
does). Compose file secrets are bind mounts, so host ownership is what the container
sees:

| File | Owner | Mode | Read by |
|---|---|---|---|
| `secrets/` | root | 0700 | nobody on the host but root |
| `postgres_password` | root | 0400 | postgres entrypoint, backup service (both root) |
| `database_url`, `model_key`, `embedding_key` | 10001 | 0400 | migrate, app, worker |
| `sandbox_token` | 10001 | 0400 | app, worker (client) and sandbox-broker |
| `egress_key` | 10001 | 0400 | sandbox-broker and sandbox-egress (per-session proxy credentials) |
| `tools/<NAME>` | 10001 | 0400 in a 0500 dir | sandbox-broker only; injected per exec when policy allows |
| `backup/server.key` | root | 0400 | `scripts/offsite.sh` (host) |

`deploy.sh` must run as root. It generates the database password, sandbox token and
egress key once and never prints them. Provider keys: write them into `secrets/model_key` / `secrets/embedding_key`
(root may need `chmod u+w` first), then redeploy; `deploy.sh` re-applies ownership.

## Traefik

The route goes into the directory the **running** Traefik's file provider watches:
`deploy.sh` reads `--providers.file.directory` from the Traefik container and maps it
through its mounts to the host path (on the VPS: `/docker/traefik/dynamic`). It also
checks that Traefik uses host networking (so `127.0.0.1:<port>` is the host) and that
the entrypoint and cert resolver exist. Overrides: `TRAEFIK_DYNAMIC_DIR`,
`TRAEFIK_ENTRYPOINT` (default `websecure`), `TRAEFIK_CERT_RESOLVER` (`letsencrypt`),
`TRAEFIK_UPSTREAM_HOST` (`127.0.0.1`).

## First deploy

1. `git clone` this repository to `/opt/avraxe`, check out the release. Run as root.
2. Loopback only, no public route: `scripts/deploy.sh`
3. `docker compose -p avraxe run --rm --no-deps migrate bootstrap --tenant "<name>" --owner "<name>"`
   prints the owner token once.
4. Going public, only after DNS for the domain points at the VPS:
   `AVRAXE_DOMAIN=<domain> scripts/deploy.sh`, then check HTTPS and
   `docker logs traefik-traefik-1` for errors.

## Releases and rollback

Each release is its own image tag (`git rev-parse --short HEAD`), so earlier releases
stay on the host. On a running stack `deploy.sh` first takes a verified backup
(path in `.deploy/predeploy_backup`), then starts the new release. If it does not
become ready (migration failure, failing `/readyz`, worker not running), the previous
release's app and worker are started again and the deploy exits non-zero.

Order of a deploy: build the release image and the sandbox image → secrets →
`scripts/validate-config.sh` (Compose, `.env` keys, `loadConfig()` and the sandbox
policy, all with the release's own code; nothing changes if it fails) → pre-deploy
backup → support services → migrations once → `app`, then `app-b`, each healthy before
the next (zero downtime behind Traefik) → worker. Only release-tag images beyond the
current, previous and one older are pruned.

`scripts/rollback.sh` returns to `.deploy/previous_tag` (or `--to <tag>`):

- Code only (default). Migrations are additive, so older code runs on a newer schema.
  Note that **redeploying** that older release with `deploy.sh` then fails its
  migration check ("applied migration … missing from disk"): roll forward instead,
  or use `--restore`.
- `--restore <dump name>` also replaces the database with a backup, after taking a
  safety backup of the current one. Use the pre-deploy backup to undo a migration.

## Operations

Monitoring, self-healing, encrypted off-site backups, restore verification, disaster
recovery and owner-token recovery: [OPERATIONS.md](OPERATIONS.md). Health endpoints:
`GET /healthz` (process), `GET /readyz` (database + migrations current; 503 while draining).

## Risks to know

- Traefik reads every file in its dynamic directory. A malformed `avraxe.yml` could
  disturb routing for the whole host, Sentinel included. `deploy.sh` renders and
  YAML-parses the file before moving it into place atomically.
