# Build state

_Updated 2026-12-06. Branch `claude/sentinel-audit-hardening-e25ck6`._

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

## Not verified

- **Docker image and Compose stack: never built or started.** This environment has no
  Docker daemon. CI's `image` job builds the image and validates the Compose file;
  that job's result is the first real check.
- No real model or embedding provider has been called. Every model call in tests is mocked.
- The vector distance bound (0.35) and fusion weights have not been benchmarked. The Sentinel memory benchmark has not been reproduced.
- No deployment has happened. `scripts/deploy.sh` has had a syntax check only.

## Blocked on owner input or access

- **VPS deployment** needs shell access to the VPS (this session has none) and the Avraxe domain name.
- **Off-host backup destination** has not been chosen.
- **Red Teamer Kali workstation** needs VPS access, plus a decision on isolation. Nested KVM is often unavailable on rented VPSes, so the options are a separate VM/VPS or a hardened container. Not started.

## Next

1. Run CI and fix whatever the image job finds. Deploy with the owner present.
2. Reproduce the Sentinel memory benchmark against Avraxe's hybrid recall and tune the distance bound from data.
3. Independent edge histories (entity/relationship versions), and learning promotion from attested experiences.
4. Further runtime adapters (Claude Code / Codex / Gemini / Hermes) behind the registry, isolated as in Sentinel's runner model.
5. Voice/telephony adapters, workstations, SDK.

One active editing agent per worktree. Claude Code and Codex follow the same
architecture; never split tasks without owner authorization.
