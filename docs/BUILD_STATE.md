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

## Agent intelligence and persistent memory

The kernel audit covered the live API, identity and task code, schemas, worker,
retrieval and graph modules, tests, console integration, and the upstream
reference-only extraction. The existing transaction queue, bitemporal storage,
outbox, hybrid ranking, and timeline UI were retained.

| Area | Gap found | Verified change |
| --- | --- | --- |
| Runtime identity | All principals in a tenant could access every agent allowed by their role | Agent-bound runtime credentials across memory, experience, task, graph, and continuity routes |
| Memory writes | Retries appended duplicate observations and independent writes could assert conflicting keyed values | Four memory kinds, owner-published organization scope, retry replay, serialized fact consolidation, explicit correction, and mutation audit |
| Temporal graph and retrieval | The graph only represented correction history and retrieval relied on a caller-supplied date | Scoped canonical entity keys and evidence-backed relationships, implicit date and look-back handling, and a shared authorized candidate set for text and vectors |
| Continuity | Tasks survived restarts, but an agent’s goal, next action and decisions had no dedicated durable history | Versioned checkpoints, prioritized unfinished work, and audited checkpoint injection into worker context |
| Learning | Experiences persisted without a governed path into retrieval or an evaluation statistic | Owner-attested outcomes, explicit lesson and preference promotion, and Brier calibration |
| Crash recovery | A worker could still renew or write until another worker swept its expired lease | Each dispatch is fenced by the live lease token and expiry. Tests cover reclaimed worker names and repeated dispatch. |

Still open are learned entity aliases, open-ended contradiction inference over
unkeyed prose, automatic learning promotion, externally validated model
calibration, production-scale retrieval and retention, and native runtime
adapters. Rank decay and working-memory expiry preserve historical reads.
Hermes, Claude Code, and Codex can use the same bearer-token contract.
Provider integrations were exercised with test doubles.

### Local verification

- `npm test` passed 35 tests against disposable PostgreSQL 16 with pgvector.
  It included a populated upgrade from the original schema, simultaneous
  migration attempts, lease recovery, concurrent writes, and two-tenant and
  same-tenant agent access checks.
- `npm run typecheck`, `npm audit`, `npm audit --omit=dev`, shell syntax checks,
  and `git diff --check origin/main` passed. Both dependency audits found zero
  reported vulnerabilities.

### Reproducible benchmark

Set `AVRAXE_TEST_DATABASE_URL` to a disposable PostgreSQL 16 server with
pgvector, then run `npm run benchmark:memory`. For the baseline source, use the
same script against `7b4514e`. The script creates and drops its own database.
The figures below came from the baseline measured before implementation and
the final functional revision `563e3b5` on the same host with Node 22.23.5.

The fixture contains 184 synthetic memories and 36 labeled retrieval queries.
Each latency percentile covers 180 requests after one warm-up pass. Hybrid
uses deterministic concept vectors. Temporal checks evaluate three date
combinations per fact. The contradiction fixture gives equal weight to
duplicate and conflicting keyed observations. The continuity fixture writes
with one HTTP server instance and reads by reconnecting to a second instance.

| Metric | Baseline | Feature revision |
| --- | ---: | ---: |
| Lexical Recall@5 / Recall@10 | 66.67% / 66.67% | 66.67% / 66.67% |
| Hybrid Recall@5 / Recall@10 | 100% / 100% | 100% / 100% |
| Lexical / hybrid MRR | 1.00 / 1.00 | 1.00 / 1.00 |
| Lexical retrieval p50 / p95 | 3.43 / 4.91 ms | 3.48 / 4.55 ms |
| Hybrid retrieval p50 / p95 | 4.53 / 6.63 ms | 4.92 / 7.23 ms |
| Structured contradiction cases | 12 / 24 | 24 / 24 |
| Temporal retrieval cases | 36 / 36 | 36 / 36 |
| Cross-session continuity cases | 0 / 12 | 12 / 12 |
| Mean estimated context tokens, lexical / hybrid | 121.83 / 137.56 | 105.83 / 121.50 |
| Relevant items per 100 estimated context tokens, lexical / hybrid | 1.0944 / 1.4338 | 1.2598 / 1.4403 |
| Contexts exceeding the 160-estimated-token limit | 0 | 0 |

The hybrid p95 increased in this run. These measurements reflect a small
synthetic corpus and local database round trips. Real model embeddings,
provider latency, and production-scale search were outside the benchmark.

## Autonomous execution kernel

Phase 3 reuses the existing task queue, lease fences, authorization, memory,
and transactional outbox. Its audit found that a successful chat response
could settle without checking a real-world objective, and there was no scored
strategy history, independent proof, or persisted recovery state. The new
operations API and native MCP bridge share one durable policy, runtime
authority, recovery log, and database-backed completion gate.

Local verification passed 49 tests, TypeScript, production and full dependency
audits with zero reported vulnerabilities, and the populated migration test.
New cases cover bad proof, provider refusals, revoked authority, owner
reauthorization, an interrupted memory write, a healthy lease beyond its
initial expiry, misleading HTTP success, MCP reconnects, and model-independent
thread and memory continuity. Deployment files were outside this change.

### Operational-scale fixture

Run this against a disposable PostgreSQL 16 server with pgvector.

```sh
AVRAXE_BENCH_DISTRACTORS=25000 AVRAXE_BENCH_CONCURRENCY=4 AVRAXE_BENCH_PASSES=2 \
  AVRAXE_BENCH_PROFILE=operational npm run -s benchmark:memory
```

The run used 25,024 synthetic memories, 36 labeled queries, four concurrent
requests, and 72 timed requests per mode after warmup. The distractors mix
runbook, incident, backup, and handoff prose with search-term overlap. The
fixture uses deterministic concept vectors. These measurements quantify
corpus pressure and do not represent real-model performance.

| Metric | Lexical | Hybrid |
| --- | ---: | ---: |
| Recall@5 / Recall@10 | 61.11% / 61.11% | 61.11% / 61.11% |
| MRR | 1.0000 | 0.8333 |
| p50 / p95 | 1,225.35 / 1,796.24 ms | 1,720.87 / 2,149.31 ms |
| Relevant items per 100 estimated context tokens | 1.1546 | 0.8506 |
| Contexts above the 160-estimated-token budget | 0 | 0 |

Structured contradiction passed 24/24, historical retrieval passed 36/36,
and session continuity passed 12/12 in this run. Indexed candidate retrieval,
real embeddings, and tests on a representative production corpus remain
open. Take the Wheel currently runs installed capability contracts. General
shell, browser and desktop execution, open-ended external research,
multi-agent delegation, and broad semantic inference are outside this release.


## Phase 4

See [Phase 4 operational intelligence](PHASE4_RESULTS.md) for reproducible held-out retrieval measurements, the earlier benchmark comparison, operation dependency semantics, and the integration contract for the existing sandbox broker.

## Phase 5

See [Phase 5 intelligence quality and execution](PHASE5_RESULTS.md) for the real-provider retrieval comparison, live broker and research evaluation, and remaining integration limits.
