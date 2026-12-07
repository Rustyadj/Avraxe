# Avraxe architecture

Agent ID is the authority for identity and state, independent of provider or channel.

## Kernel (implemented)

- `src/db` — Postgres pool, transactions, checksummed additive migrations under an advisory lock.
- `src/identity` — tenants, principals, hashed bearer tokens, role permissions. Authentication resolves a principal; every operation states the permission it needs; every query is tenant-scoped.
- `src/agents`, `src/memory` — agents, bitemporal memory versions, experiences, hybrid recall, embedding backfill, the timeline graph view.
- `src/execution` — durable tasks. Postgres is the single source of truth: no external queue to drift from. Claim with `FOR UPDATE SKIP LOCKED`, leases renewed by heartbeat, every transition fenced on lease ownership. A runtime declares whether re-dispatch could repeat a side effect (`atMostOnce`); such work interrupted after dispatch is parked as `needs_review`, never silently re-run.
- `src/events` — transactional outbox, read by (txid, id) below the oldest in-flight transaction so a late commit is never skipped.
- `src/runtimes` — runtime registry. Model resolution: agent's persisted model, then deployment default; otherwise `MODEL_UNAVAILABLE`, never a substitute. Requested and provider-reported models are both recorded.
- `src/http` — API and console; `src/cli.ts` — `migrate`, `bootstrap`, `serve`, `worker`.

Target: packages/kernel, identity, memory, knowledge, learning, execution, governance, events, runtimes, communications, workstations, sdk; API/worker/console separated by contracts. Use PostgreSQL/pgvector, scoped authorization, transactional outbox, durable workflow orchestration and benchmarked hybrid retrieval. Avoid application-specific modules.

Temporal semantics: facts have valid and recorded intervals; correction closes the recorded interval, preserves prior valid segment where required, inserts successor atomically. Query both clocks independently. Extend to entity/edge evidence and independent graph projections. Preserve Claude's original timeline interface.

Cognitive cycle: observe, retrieve, plan, authorize, execute, verify, reflect, learn. Distinguish observation, claim, evidence and independently verified outcome. Resourcefulness means bounded recovery of authorized work; never bypass binding restrictions. Learn preferences/skills from evidence, not mere agreement or successful-looking output.

One agent across chat, voice, calls and SMS. Voice is an adapter (GPT-Live) and telephony a transport (Telnyx); do not replace agent reasoning. Workstation provider supports isolated persistent disks, terminal, desktop, takeover and controlled secrets. Model switching preserves identity. These target integrations are not enabled in the initial slice.
