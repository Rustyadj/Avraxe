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
- `public/` — owner console: vanilla ES modules, no build step and no dependencies, under a `default-src 'self'` CSP. `core/` (DOM, API client, router, theme, live event cursor), `ui/` (components, shell, command palette), `views/` (one lazily loaded module per route). The knowledge graph (`views/graph/`) runs the shared `src/lib/graph` modules in the browser and follows the outbox for live updates. Static files are served from an allowlist built at first request (`src/http/console-assets.ts`).

Target: packages/kernel, identity, memory, knowledge, learning, execution, governance, events, runtimes, communications, workstations, sdk; API/worker/console separated by contracts. Use PostgreSQL/pgvector, scoped authorization, transactional outbox, durable workflow orchestration and benchmarked hybrid retrieval. Avoid application-specific modules.

Temporal semantics: facts have valid and recorded intervals; correction closes the recorded interval, preserves prior valid segment where required, inserts successor atomically. Query both clocks independently. Extend to entity/edge evidence and independent graph projections. Preserve Claude's original timeline interface.

Cognitive cycle: observe, retrieve, plan, authorize, execute, verify, reflect, learn. Distinguish observation, claim, evidence and independently verified outcome. Resourcefulness means bounded recovery of authorized work; never bypass binding restrictions. Learn preferences/skills from evidence, not mere agreement or successful-looking output.

One agent across chat, voice, calls and SMS. Voice is an adapter (GPT-Live) and telephony a transport (Telnyx); do not replace agent reasoning. Workstation provider supports isolated persistent disks, terminal, desktop, takeover and controlled secrets. Model switching preserves identity. These target integrations are not enabled in the initial slice.

## Active recovery

Figure It Out plans against the owner's intended outcome, capability allowlist, eligible executors and independent acceptance contract. Before an operation dispatches, Take the Wheel checks current authority and examines up to five registered approaches, including prior agent-scoped outcomes for the same capability and configured target. The policy calls for three researched approaches and at least two viable attempts when fallback work is necessary. The kernel tries further eligible routes within the same capability, records the available routes and their outcomes, and completes only with nonempty evidence from a distinct verifier. Interrupted discovery and temporarily missing worker capabilities can be requeued within the existing claim budget. An approach that may already have acted keeps its original fenced dispatch record.

Classifications describe the cause, whether automated recovery is available, and a next action. Provider restrictions, security restrictions, and missing credentials stop automatic dispatch. Authorization failures can be held for owner review. Explicit provider restrictions are detected through structured runtime signals and never trigger alternate model, provider or tool dispatch. Current task authority is checked again before runtime dispatch and before a chat retry. External clients hold a tenant- and agent-bound planning lease. An operational failure in that session can be retried by the same client. An explicitly selected handoff is supported after a committed plan has run and requires operational replanning.

Codex and Claude Code use the existing native launcher. Hermes uses the same authenticated stdio MCP interface. Set `AVRAXE_PLANNING_CLIENT=hermes` in the Hermes MCP server's environment along with the usual agent token and API origin. The planning allowlist is `avraxe_objective_inbox`, `avraxe_claim_objective`, `avraxe_objective_status`, `avraxe_objective_progress`, `avraxe_submit_objective_plan`, `avraxe_report_objective_failure`, `avraxe_capabilities`, and `avraxe_memory_recall`. Failure reports carry a live lease and a stable code. External failure reports identify the client as the source. Provider-specific formats without a structured refusal signal remain observable as operational or unclassified outcomes. A clean client exit alone earns no completion credit.

PostgreSQL retains the original goal and inputs, discovery and failure history, and verified proof. The background worker consolidates verified recoveries into private procedural memory with idempotent writes and a fresh permission check. It records the capability, approach, verifier and source operation, leaving raw inputs, outputs and credentials in their original scoped stores. Future operations use scoped history to prioritize strategies and still research their prerequisites. Figure It Out uses procedural memory as evidence during planning.

Objective status provides an outcome of pending, complete, partial, or blocked. It includes independently verified work from any revision and the recorded blocker. A binding operation failure prevents new sibling dispatch and cancels still-queued siblings. Work already dispatched can settle separately. Objective completion requires independent acceptance evidence, even if all execution steps previously succeeded.

An objective held because its sponsor or acceptance verifier lost authority
checks the same prerequisite again every 30 seconds. Only the original
authority can satisfy the check. When restored, the worker resumes the
recorded stage and preserves independently verified steps. Operation holds
continue to use the existing owner authorization and review controls.

`GET /api/agents/:id/recovery/metrics` reports 30-day rates. Operation counts are scoped to the executor. Objective completion and partial completion are scoped to the planner. Recoverable incidents count once per terminal operation, repetition means an earlier run of the same scoped capability and code, and recovery latency runs from the first recoverable failure to a verified result. Strategy reuse counts verified operations that selected a learned approach after a prior failure with that capability. Unnecessary refusals and preventable failures count explicitly classified terminal failures. A zero count describes the observed classifications in the sample. Chat and native client failures remain available through task failure history and objective events, respectively. Empty denominators return null.
