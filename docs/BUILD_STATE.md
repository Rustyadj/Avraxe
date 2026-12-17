# Build state

## Console redesign: live knowledge graph (2026-12-16, branch `claude/lucid-galileo-bp0zp2`)

The owner console (`public/`) is rebuilt around a live, interactive knowledge graph. Every earlier console
feature is kept and ported to the new design system: objectives, execution, chat, workstation (including the desktop
viewer and terminal), devices, memory, reflection, procedures, git knowledge, agents, communications, activity,
health and settings. It uses vanilla ES modules, zero new dependencies, no build step and a `default-src 'self'` CSP.

- Graph: a canvas force layout (Barnes-Hut, deterministic) seeded from Sentinel's `layoutTimeline`, carrying
  Sentinel's visual semantics. It adds valid and recorded clocks, replay, a scrubber, lenses (project hubs, shared
  knowledge, conflicts), search, keyboard navigation, pinning, an inspector (what changed, provenance, version history,
  connections at t), and in-place observe and correct. Owner instructions are the dock's decision markers.
- Live: the console follows the transactional outbox (`GET /api/events?latest=` then `?after=`). The graph reloads on
  memory and cognition events for the agent and marks arrivals. Agent-bound tokens (403) fall back to a 20 s refresh.
- Server: `GET /api/agents/:id/graph/timeline` (`src/memory/knowledge-timeline.ts`), `latestEvents` in the outbox,
  and allowlisted static serving that type-strips the shared `src/lib/graph` modules for the browser. Model
  adaptations are listed in `docs/MIGRATION_MANIFEST.md`.

```
npx tsc -p .                                                         → pass
node --test test/timeline-model.test.ts                              → 6/6 (Sentinel cases unchanged + retraction/lineage)
node --test test/knowledge-timeline.test.ts (Postgres 16 + pgvector) → 4/4 (contract, scoping, assets/CSP, event cursor)
node --test test/console-force.test.ts                               → 3/3 (determinism, pinned/ring order, coincident nodes)
npm test (AVRAXE_TEST_DATABASE_URL, local Postgres 16)               → 173/174
```

The one failure is `the HNSW expression index serves approximate recall…`, with
`invalid configuration parameter name "hnsw.iterative_scan"`. This container's Ubuntu pgvector is 0.6.0 and the
parameter arrived in 0.8.0, which CI uses. The same test failed on the untouched baseline (160/161) before this work.

Browser verification ran Playwright with the preinstalled Chromium against a scratch database. The demo data was
seeded through the public API: 2 agents, about 40 memories across 2 projects and shared knowledge, relationships,
2 corrections, and 2 contradictions found by a reflection run.

- All 16 routes in dark, light and a 390 px mobile viewport: no console errors, page errors, CSP violations or
  failed requests.
- Exercised: graph search, Show superseded, scrubbing, recorded-axis replay, the Conflicts lens, palette recall,
  and observe and correct through the UI (the new version is selected with its history).
- Live arrival: a memory posted through the API appeared in an open graph as "+1 new" within about 4 s.

Defects found and fixed during that run:

- The histogram bars' `empty` class collided with the `.empty` component.
- The first fit ran before the canvas was measured.
- Sentinel's one-line event titles read badly with sentence-length memories. A `relatedId` was added and the console
  renders "Replaces/Contradicts “…”".
- The scrubber range ignored the selected clock.

Known limits:

- Live updates poll the outbox every 2 s; there is no push stream.
- The timeline returns at most 1000 memory versions per agent and reports `truncated`.
- Chat still polls its task.
- `GET /api/agents/:id/graph` (`src/memory/graph.ts`) is kept for API compatibility; the console no longer uses it.

## ChatGPT integration repair, gateway 1.1 (2026-12-13, branch `claude/ecstatic-einstein-z0w8bc`)

Owner report: ChatGPT recognizes @Avraxe OS but cannot invoke `list_agents`. Root causes and fixes in
`docs/integrations/CHATGPT_VOICE_INTEGRATION.md` ("Repair"). Summary: gateway answered 406 to a narrow `Accept`
and the relay forwarded the caller's; relay passed gateway 401/`WWW-Authenticate` to ChatGPT as a sign-in
challenge; relay errors lacked JSON-RPC ids; strict argument checks refused nulls/extra keys/free-text IDs;
availability ignored the host bridge. Canonical tools `list_agents`, `get_agent_status`, `message_agent`,
`assign_task`, `get_task_status`, `list_tasks`, `cancel_task`, `system_health` (old `avraxe_*` names still callable).
Relay `GET /health` checks the whole chain without secrets.

```
node_modules/.bin/tsc -p .                                       → pass
node --test test/voice-gateway.test.ts (real Postgres 16+pgvector) → 11/11 pass (3 new: compatibility, bridge-aware roster, full chain client→relay→gateway→worker)
node --test integrations/chatgpt/site-relay/test/relay.test.js     → 5/5 pass
npm test                                                         → 144/144 pass
regression check: with Accept normalization removed, initialize with Accept: application/json → 406 (test fails as expected)
```

Not done from this session (no VPS shell, no ChatGPT login): production deploy, Site republish, iPhone tests.
Owner steps 1–6 in the integration doc. Live probes made: relay `/mcp` → Sites OAuth 401 (published, signed-in
only); gateway `/mcp` without token → 401; DNS has A 187.124.66.30 and AAAA 2a02:4780:4:d29c::1.


## ChatGPT voice gateway (2026-12-13, branch `claude/chatgpt-voice-gateway`)

Authenticated Streamable-HTTP MCP gateway at `/mcp` (24 tools) over the existing kernel, migration 023
(voice sessions, agent aliases, coordinations, audit), host native bridge for `claude`/`codex`/`hermes`
runtimes, MCP-only Traefik route option, and the ChatGPT Site relay for the "Avraxe OS" plugin.
Design, security and owner steps: `docs/integrations/CHATGPT_VOICE_INTEGRATION.md`.

```
node_modules/.bin/tsc -p .                                    → pass
node --test test/voice-gateway.test.ts (real Postgres, worker, MCP client) → 8/8 pass
node --test integrations/chatgpt/site-relay/test/relay.test.js → 2/2 pass
full suite (test/**/*.test.ts)                                → 136/136 after updating the pinned migration list
```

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


# Operational readiness (infrastructure)

_Branch `infra/operational-readiness`, 2026-12-07. Infrastructure only: the execution
kernel (`src/operations`) is unchanged; it reaches sandboxes through
`src/sandbox/client.ts` per [EXECUTION_INFRA_API.md](EXECUTION_INFRA_API.md)._

Added: sandbox broker and egress proxy (`src/sandbox`, `deploy/sandbox`), two API
replicas with drain-before-close and rolling deploys, config validation before any
change, encrypted off-site backup shipping with automated restore verification,
volume snapshots, a monitor with self-healing, systemd timers, redacted diagnostics,
break-glass `recover-owner`, capability-dropped Postgres/backup, digest-pinned base
images, Dependabot, and CI for all of it. Runbook: [OPERATIONS.md](OPERATIONS.md).

## Acceptance evidence (staging project `avraxe-staging`, same host, loopback only)

| Criterion | Command / observation | Result |
|---|---|---|
| Worker crash recovery | Earlier cycle: SIGKILL mid-task → lease recovery, attempt 2 succeeded; host `kill -9` → Docker restart. CI: monitor heals a stopped worker | pass |
| Server restart recovery | `docker kill` of all 7 containers (Docker treats it as a manual stop, as when a stack is not brought back after reboot) → `scripts/monitor.sh` started all services in dependency order; ready on the 3rd run; tenants/memory counts unchanged | pass |
| Persistent memory after redeploy | Eight releases deployed over the same data (09b50f5 → 00b8547 → … → zdt4); the agent, its memory version, the tenant and the owner token survived (`/api/me` 200 with the token issued on 09b50f5); broker restarts adopted live sandboxes (`adopted: 2`) | pass |
| Backup restoration | `scripts/offsite.sh run`: 14 files encrypted, shipped to a directory destination and verified; newest dump fetched back, decrypted, both checksums matched, restored into a scratch DB (8 migrations, 1 tenant, 1 memory version). Decrypted independently with an owner-only key: checksum identical. A 1-byte change at the destination is detected | pass |
| Reliable rollback | Earlier cycle: auto-rollback on a failing migration, code-only and `--restore` rollbacks. CI: deploy `ci2`, `rollback.sh` → `ci`, both replicas ready | pass |
| Zero-downtime deploys | Throwaway Traefik (production image) in front of both replicas, 50 req/s during `deploy.sh`: without drain 13 errors of 5382; with drain **0 of 6316** | pass |
| Isolation from other services | Only `avraxe-staging-*` / `avraxe-*` containers, volumes and networks touched; Sentinel and Traefik untouched; sandbox egress refused for the host's public IP, Docker gateway, metadata IP and loopback-resolving names | pass |
| Secure credential handling | Secrets 0400 in a root-only 0700 dir, owned by root or uid 10001 (no host account); no secret value in any container log or audit file; tool secret redacted from output and absent from the next exec; diagnostics redact tokens/URLs/keys | pass |
| Reliable health monitoring | `scripts/monitor.sh`: 19 checks incl. worker LISTEN, stuck leases, broker, disk/mem/load, backup and restore freshness; JSON status; webhook on state change | pass |
| Controlled autonomous tool execution | `test/e2e/sandbox-smoke.mjs` (15 checks, in CI) plus manual: no network, no caps, read-only, pid/mem/time/output limits, tenant isolation, default-deny policy, audit log, browser screenshot through the proxy | pass |
| Kernel ↔ sandbox integration (live) | The kernel's `workspace.file.verify` against the live broker on staging: an agent-bound operator token queued Take the Wheel operations; the agent's file built inside its sandbox → `VERIFIED_COMPLETE` with stored broker read-back evidence (sha256, 36 bytes); a wrong digest → `BLOCKED`, no evidence. Required switching broker session ids to UUIDs (the kernel validates them as UUIDs; 24-hex ids would always have failed) | pass |
| External agent integration readiness | Typed client with failure-cause mapping; broker API documented; operator MCP bridge from the kernel work unchanged | ready, not exercised by a live external agent |

Other results: `npm test` 57/57 against pgvector 16 (incl. 7 sandbox unit tests and
owner recovery); `tsc` clean; shellcheck clean; `npm audit` 0; Trivy 0 fixable
HIGH/CRITICAL in `avraxe-os`, `avraxe-sandbox-shell` and `avraxe-sandbox-browser`
(after removing npm from the browser image); fresh Postgres init works with the
reduced capability set.

Bugs found and fixed during verification: an IPv4-mapped IPv6 deny rule made Node's
`BlockList` deny every IPv4 address (regression test added); a file bind mount hid
policy edits from SIGHUP reload (now a directory mount); off-site verify picked an
arbitrary file instead of the newest; the manifest was written before the ciphertext
existed; rolling deploys dropped ~0.25 % of requests until drain-before-close.

## Not verified

- A real host reboot (needs an owner maintenance window; Docker `live-restore` is off, so a daemon restart also restarts Sentinel).
- An rclone remote (no destination chosen; the directory destination was used).
- gVisor runtime (`AVRAXE_SANDBOX_RUNTIME=runsc`): not installed.
- Capabilities that *execute* in the sandbox (the kernel's only sandbox capability so far reads and verifies a file).

## Owner decisions needed

1. **Domain + DNS** for public exposure (`AVRAXE_DOMAIN=… scripts/deploy.sh`).
2. **Off-site destination** for backups: a second disk/mount (free) or a cloud remote (may cost money; not activated).
3. **Owner backup certificate** in `config/backup-recipients/` so backups can be decrypted without this server.
4. **gVisor** (`runsc`) for stronger sandbox isolation: requires installing a runtime and reloading Docker's configuration on the shared host.
   Prepared: `scripts/gvisor.sh` (status / install / verify / enable / disable / remove). Binaries are sha512-verified, the runtime is registered with `systemctl reload docker` (SIGHUP, no container restart), only the broker is recreated, and `disable` is the rollback. Every mutating step requires `AVRAXE_OWNER_APPROVED=1`. **Not run.**
5. **Sandbox grants**: which tenants get `egress`, `browser`, or tool credentials (default: none).

## Phase 5

See [Phase 5 intelligence quality and execution](PHASE5_RESULTS.md) for the real-provider retrieval comparison, live broker and research evaluation, and remaining integration limits.


## Phase 6

See [Phase 6 live operations and evaluation](PHASE6_RESULTS.md) for published-broker acceptance, native client results, recurring authorization, and full-scale memory measurements.

## Phase 8

See [Phase 8 agent command and memory evaluation](PHASE8_RESULTS.md) for the durable objective protocol, native handoff, migration and deployment coordination, and matched and expanded memory benchmarks.

## Incident 2026-12-12: sandbox images pruned; CI credential-check flake

**Production outage (execution only, API unaffected).** The host's daily
`docker image prune -af --filter until=24h` cron removes every image no container
references. The sandbox images run only on demand, so they were deleted (~2026-12-08):
broker `/healthz` reported no available profile, the monitor restarted the broker every
~3 minutes, and nightly `offsite.sh snapshot` failed (it uses `avraxe-sandbox-shell:1`).
The previous release image `avraxe-os:37e39f1` was removed too, so `rollback.sh` would
have refused ("image … is not on this host").

Recovery (2026-12-12 07:10–07:19 UTC): rebuilt shell/browser/agents from the deployed
tree, rebuilt `avraxe-os:37e39f1` from `git archive 37e39f1`, pinned all five images.
Verified: broker healthy; `sandbox-smoke.mjs` in the prod app container 15/15; `offsite.sh`
snapshotted 3 volumes and its restore drill passed (12 migrations).

Fix (`scripts/lib.sh` `pin_images`): a created, never-started container
(`<project>-pin-<image>`, label `avraxe.pin`, no network, no Compose/broker labels) per
installed sandbox profile and for the current and previous release. `deploy.sh` and
`rollback.sh` refresh pins; stale release pins are dropped so release pruning still works.
`monitor.sh` rebuilds a missing installed profile (recorded in `.deploy/sandbox_profiles`;
flock, nice) and warns when the rollback image is missing.
Verified: a pinned labelled test image survived `docker image prune -af --filter label=…`
and was removed once unpinned; the monitor block rebuilt a missing profile on run 1 and
reported ok on run 2; shellcheck clean.

**CI flake ("Diagnostics never print credentials", failed on #15 and #16, passed on rerun).**
Not a leak: `diagnose.sh` runs with `pipefail` and ended with
`compose logs | grep -E 'error|warn…' | tail`; on a stack that logged no warning or error,
grep's "no match" became the script's exit status 1, and the step failed without output.
Reproduced (`AVRAXE_PROJECT=avraxe-repro scripts/diagnose.sh` → exit 1), fixed (→ exit 0,
"none in the last 24h"). The CI step now names which half failed and counts leaked lines
instead of echoing them.
## Desktop connectors (2026-12-12)

Contract and status: [DESKTOP_CONNECTORS.md](DESKTOP_CONNECTORS.md). Migration 014 (013 is
reserved by Codex's draft #16; migrations apply by version, so order of merge does not matter).
- `npm test`: 82/82 (77 existing + 5 device tests, real connector process vs. API + Postgres).
- `test/e2e/desktop/acceptance.ts` on a **simulated** desktop (Xvfb in Docker): 17/17.
- Windows: PowerShell scripts and installer parse (pwsh), C# interop compiles. **Not executed on Windows.**
- Linux installer: enrol + run + disconnect as a non-root user in a clean container.
- Not verified: a physical device, Wayland, a real login session; remote devices need the
  public HTTPS route (owner decision: domain/DNS).

## Active Refusal Prevention

- Base inspected: `6c6213d`. Migration 015 adds scoped runtime failure history, a planning-client identifier, and recovery consolidation state.
- `npm run typecheck`, `git diff --check`, and `npm audit --omit=dev` passed. The dependency audit reported zero vulnerabilities.
- `npm test` passed 88 tests on disposable PostgreSQL 16 with pgvector. The recovery evaluation investigated three routes, recovered with the third, verified independent proof, consolidated one private procedural memory, and took one attempt in the following matching run. It also checked credential revocation, explicit provider refusals, verified partial completion, and cross-tenant access.
- The live `scripts/evaluate-native-mcp.ts --objective-handoff codex claude` fixture moved from `MEMORY_NOT_FOUND` to `VERIFIED_COMPLETE` in revision two. The independent verifier was `authoritative-version-read`, and the procedure was persisted.
- Hermes Agent 0.19.0 connected through its real stdio transport and discovered the recovery tools in the shipped agents image. The authenticated reporting path was exercised against the Avraxe HTTP API with a disposable Hermes-scoped agent token. A credentialed Hermes model turn was outside this verification.

## Phase 8 recovery and managed planning

PR #14 was already merged with passing test, image, and stack checks. The
Phase 8 checkout is `/root/avraxe-phase8` on
`codex/phase8-objective-evidence`. Claude's broker v2 is in
`/root/avraxe-infra` on `infra/live-execution` (PR #15).
Hermes planning consumes the existing broker session, exec, and cleanup
contract. Set `AVRAXE_HERMES_AGENT_GRANTS` to a JSON list of
`{tenantId, agentId, provider}` grants and set `AVRAXE_HERMES_MODEL` for
agents without a model. The broker policy must allow the agents profile,
provider egress, and the provider credential for that tenant.

The first test run failed because `AVRAXE_TEST_DATABASE_URL` was unset.
CI's pinned image, the existing disposable Phase 8 instance, and the
existing infrastructure test instance were reviewed. A fresh container
using CI's image was selected to isolate the suite and benchmark from each
other's prior runs and from Claude's infrastructure tests.

```sh
docker run -d --rm --name avraxe-phase8-verify-pg \
  --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD=avraxe_ci pgvector/pgvector:0.8.0-pg16
export AVRAXE_TEST_DATABASE_URL="postgresql://postgres:avraxe_ci@$(docker port avraxe-phase8-verify-pg 5432)/postgres"
npm run typecheck
npm test
node --experimental-strip-types scripts/evaluate-native-mcp.ts codex --objective-handoff claude
```

Typechecking and 76 tests passed. The missing-variable run now reports
the setup error without a secondary cleanup exception. The managed
planning regression runs two approaches, feeds the first failed
acceptance result back to the planner, and verifies completion through
an authoritative read. It retains both plan revisions.

The live Codex-to-Claude handoff completed in two revisions after
`MEMORY_NOT_FOUND`. A separate executor reached `VERIFIED_COMPLETE`,
the authoritative version read passed, and the recovery produced a
persisted procedure. Hermes CLI flags and zero available tool schemas
were checked in the agents image. Hermes provider calls require an
authorized credential grant and were not verified in this run.

## Phase 10 live intelligence

The Phase 10 branch integrates the committed Phase 9 cognitive engine and draft #16 Hermes planner. It preserves the Phase 9 worktree's uncommitted edits. See [Phase 10 results](PHASE10_RESULTS.md), the [implementation register](AVRAXE-MASTER-IMPLEMENTATION.md), and the [security audit](audits/AVRAXE-PHASE10-AUDIT.md).

Phase 10's disposable PostgreSQL verification passed 102 tests. Authenticated Codex and Claude Code each verified both restart objectives and reduced attempts from three to one. Authenticated Hermes also verified both objectives across a worker restart and reduced attempts from three to one. The live broker reported 1,195 → 1,669 input and 173 → 184 output tokens. TypeScript and the production dependency audit passed. Production Hermes still requires a dedicated credential and per-agent grant.

## Phase 11 platform activation

The command center now reads tenant-scoped agent, objective, task, workstation,
device, memory, reflection, communication, and audit state from the API. The owner
can configure an agent, provision a container workstation, run and cancel streamed
terminal commands, and inspect independent objective verification.

Migrations 017 and 018 add workstation identity, Git projection receipts, agent
communication preferences, and deduplicated provider events. PostgreSQL remains
canonical. See [Phase 11 results](PHASE11_RESULTS.md) and the
[production audit](audits/AVRAXE-PHASE11-AUDIT.md) for acceptance evidence and open work.

The first production release, `a6539e5`, provisioned Avraxe Operator and
completed two authenticated Codex objectives. A worker restart separated the
runs. Verified strategy reuse reduced artifact attempts from two to one.

The final Phase 11 release, `6c69a0c`, verified the terminal lease fix and ran
a third production objective through the supervised Codex launcher. The host
is ready on both Avraxe loopback ports and the populated backup restored.

## Platform continuation

See [platform continuation](PLATFORM_CONTINUATION.md) for the recovered
production baseline, agent-scoped Hermes credential lookup, device grants,
Git imports, CSP store transport, DNS checks, and remaining prerequisites.
The combined local suite passed 114 tests on disposable PostgreSQL 16 and
pgvector with `npm test`. `npm run typecheck` and all eight release checks
passed. PR #28 deployed as `25c1245`. The production acceptance exercised Git
export, recording, import, and worker promotion, plus agent-scoped device
command denial, delivery, and revocation via a real loopback connector.
Both replicas were ready and Sentinel's IDs matched the Phase 11 baseline.

## Phase 9 reconciliation

Branch `claude/reconcile-phase9` ports the rest of Phase 9 onto Phase 11 main. It adds additive migration
`019_usage_and_event_times` (016–018 are deployed and unchanged), evidence-linked event times, and a bounded lexical tier.
See [the reconciliation report](PHASE9_RECONCILIATION.md).

- `AVRAXE_TEST_DATABASE_URL=postgres://…@127.0.0.1:55432/postgres npm test`: 113/113 pass; `npm run typecheck` clean.
- Upgrade from a populated 001–018 database applies only 019, is idempotent, keeps NULL usage, backfills event times, and refuses edited migrations.
- BEIR at 250,000 memories, HNSW: balanced 54.75% Recall@10 at 190 ms p95 (was 528 ms), semantic-first 56.33% at 179 ms (was 599 ms). No recall regression at 25k, 100k or 250k.
- LongMemEval-S (470 cases), balanced with event-time candidates: temporal Recall@10 71.23% → 74.02%; still opt-in.

## Embedding server (CPU, opt-in)

`AVRAXE_EMBEDDINGS=1 scripts/deploy.sh` runs `BAAI/bge-small-en-v1.5` (pinned revision
5c38ec7c) in Text Embeddings Inference `cpu-1.10` (digest-pinned) as the Compose service
`embeddings`: uid = app uid, read-only root, no capabilities, an internal network shared only with
the API and worker, bearer auth with `secrets/embedding_key`, no internet (the model is fetched
once into the `embedding_models` volume by `prefetch_embedding_model`). The choice is remembered
in `.deploy/embeddings.env`, which every ops script loads; `AVRAXE_EMBEDDINGS=0` disables it, and
recall falls back to lexical. Vectors match the benchmarked encoder: mean cosine 0.9997 and 97%
nearest-neighbour agreement against fastembed's ONNX BGE. A query takes 21 ms p50 on 1 CPU in
~280 MB. Versioned migration between models uses `AVRAXE_EMBEDDING_NEXT_*` and
`avraxe embeddings status|activate|rollback` (migration 021).

## Hermes MCP reconnect after configuration normalization, 2026-12-15

Hermes can strip managed comments when it rewrites its configuration. Reconnect now
recognizes the exact Avraxe-managed layout after that rewrite and rotates its credential
in place. An existing custom Avraxe entry or multiple entries cause an explicit error.
The regression test covers one reconnect, preservation of adjacent settings, and both
error cases. Type checking, the five focused tests, and a secret-free local replay
against the pre-reconnect configuration passed. The audit prepared this change off
the live checkout because restarting the host operations service interrupts active jobs.
