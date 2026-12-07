# Build state

_Updated 2026-12-07. Branch `claude/sentinel-audit-hardening-e25ck6`._

## Implemented in this cycle

PostgreSQL/pgvector kernel replacing the SQLite development slice. The SQLite store
(`src/store.mjs`, `src/server.mjs`, `src/graph.mjs`) is removed and its tests ported;
its behaviour (bitemporal observe/correct/snapshot/history, recall, experiences,
graph, console routes) is preserved on Postgres.

Sentinel audit findings applied (see Sentinel `docs/audits/2026-12-06-platform-audit.md`, PR #96):

| Sentinel finding | Avraxe |
|---|---|
| Status strings with no DB constraint | `task_status`/`principal_role` enums plus CHECKs tying status to lease and finish fields |
| Two sources of truth (DB row vs Redis queue) | Postgres is the only task store; no external queue |
| Stalled jobs re-ran non-idempotent agent calls | `at_most_once` runtimes: interrupted-after-dispatch work becomes `needs_review` |
| Ghost runs after a worker crash | Lease expiry recovery in one atomic statement, safe on every worker |
| Deploy SIGKILLed in-flight work | 90 s worker drain, 120 s `stop_grace_period`, undispatched work released without spending an attempt |
| Non-constant-time secret comparison | Tokens looked up by SHA-256 through a unique index; plaintext never stored |
| Retrieved memory concatenated raw into prompts | Escaped `<memory>` fences with provenance attributes |
| Semantic retrieval never live | Hybrid lexical + pgvector, reporting which mode ran; embedding outages degrade to lexical |
| No scheduled backups or restore drill | `backup` service with verified dumps, plus `scripts/restore-drill.sh` |
| No container resource limits | CPU/memory limits on every service; read-only root, no capabilities, non-root image |
| Authentication treated as authorization | Per-operation permission checks; cross-tenant reads indistinguishable from absence |

## Verification (actual commands and results)

Throwaway Postgres 16 + pgvector at 127.0.0.1:55439; tests create and drop their own databases.

```
npm ci                    → 0 vulnerabilities
npm run typecheck         → pass (tsc 5.9, strict, noUncheckedIndexedAccess)
npm test                  → 25/25 pass, repeated 3× with no flakes
npm audit --omit=dev      → 0 vulnerabilities
```

Process smoke test (real `migrate`, `bootstrap`, `serve`, `worker` processes; mock
OpenAI-compatible endpoint on loopback): migration applied once and was a no-op the
second time; chat returned the mock answer with the memory injected; task
`succeeded`, `requested_model=mock-1`, `actual_model=mock-1-served`, attempts 1.

Backup: `scripts/backup.sh` wrote and verified a dump; `scripts/restore-drill.sh`
restored it into a scratch database (1 migration, 1 tenant, 1 memory version, 1 task)
and dropped the scratch database.

### Deployment verification on the VPS (2026-12-07)

Staging project `avraxe-staging` on 127.0.0.1:3110 next to the running Sentinel,
deployed with the real `scripts/deploy.sh` (no domain, no route), then torn down.

The first boot of the unchanged PR stack failed: `migrate` exited with
`EACCES: permission denied, open '/run/secrets/database_url'` (root-owned 0600 secret
files, container uid 1000). Also found: the script's Traefik directory
`/etc/traefik/dynamic` is not the one the VPS Traefik mounts (`/docker/traefik/dynamic`),
and the port check `ss | grep -q` could race under `pipefail` (shellcheck SC2337).
Fixed as described in docs/DEPLOYMENT.md, then verified:

```
secrets/ 0 700; database_url/model_key/embedding_key 10001 400; postgres_password 0 400
sudo -u ubuntu cat secrets/database_url        → Permission denied
migrate (first deploy) ran ["001_kernel"]; every redeploy ran []
/readyz 200 {"ready":true}; worker "worker started"; Traefik container reaches 127.0.0.1:<port>
public IP:<port>                                → no connection (loopback bind)
postgres → internet                             → Network is unreachable (internal network)
auth: no token 401, bad token 401, owner 200, other tenant's agent 404 (and empty list),
      viewer write 403, viewer create principal 403, revoked token 401
chat via mock OpenAI-compatible container       → succeeded, recalled memory injected=1
worker SIGKILL mid-model-call (task dispatched, attempts=1) → lease recovered after 60 s,
      attempts=2 succeeded, idempotent re-enqueue returned the same task;
      kill -9 of the worker process → Docker restarted it (restarts=1)
persistence: compose down + deploy           → same row counts, old tokens valid
restore drill in the backup container        → passed (1 migration, 5 tenants, 1 memory version, 4 tasks)
rollback: release with failing migration      → "did not become ready", previous release
      restored automatically, /readyz 200, failed migration left no trace
rollback.sh (code only) after additive migration → older release ready on newer schema
rollback.sh --restore <pre-deploy dump>       → safety backup taken, schema back to 001 only, data + tokens valid
Sentinel and other services: containers (status, start time, restarts), Traefik files,
      networks unchanged before/after; no Traefik log lines mentioning avraxe
```

Checks: `npm run typecheck` pass; `npm test` 25/25; `npm audit` 0; shellcheck clean;
gitleaks (14 commits) no leaks; Trivy HIGH/CRITICAL fixable: 30 findings in the base
image's bundled npm and Debian packages → 0 after removing npm/corepack from the runtime
stage and applying Debian updates. CI now also runs Trivy and a `stack` job that
deploys with `scripts/deploy.sh` as root.

## Not verified

- No real model or embedding provider has been called. Every model call in tests is mocked.
- The vector distance bound (0.35) and fusion weights have not been benchmarked. The Sentinel memory benchmark has not been reproduced.
- No public route has been installed: domain, DNS and HTTPS through Traefik are untested.
- Graceful worker drain during a deploy (SIGTERM mid-call) was not exercised live; unit tests cover it.

## Blocked on owner input or access

- **Public exposure** needs the Avraxe domain and its DNS record.
- **Off-host backup destination** has not been chosen.
- **Red Teamer Kali workstation** needs VPS access, plus a decision on isolation. Nested KVM is often unavailable on rented VPSes, so the options are a separate VM/VPS or a hardened container. Not started.

## Next

1. Choose the domain, point DNS, run `AVRAXE_DOMAIN=… scripts/deploy.sh`, verify HTTPS and authentication through Traefik.
2. Reproduce the Sentinel memory benchmark against Avraxe's hybrid recall and tune the distance bound from data.
3. Independent edge histories (entity/relationship versions), and learning promotion from attested experiences.
4. Further runtime adapters (Claude Code / Codex / Gemini / Hermes) behind the registry, isolated as in Sentinel's runner model.
5. Voice/telephony adapters, workstations, SDK.

One active editing agent per worktree. Claude Code and Codex follow the same
architecture; never split tasks without owner authorization.
