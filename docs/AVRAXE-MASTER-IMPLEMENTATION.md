# Avraxe master implementation status

_2026-12-13, branch `claude/phase9-cognitive-engine` rebased on `ebc371b`._

**Avraxe is not complete.** Phase 9 delivers the cognitive memory engine, persistent awareness, runtime memory access and retrieval measurements described here. Several P0 targets and most P1 items remain open. The status column means:

- **VERIFIED WORKING**: an automated test in this repository exercises it against PostgreSQL.
- **IMPLEMENTED BUT UNVERIFIED**: code exists, but nothing has exercised it end to end.
- **PARTIAL**: some of the requirement is done; the rest is listed.
- **MISSING**: not built.
- **BLOCKED**: needs owner authority, credentials or hardware.

Design: [COGNITIVE_MEMORY.md](COGNITIVE_MEMORY.md). Measurements: [PHASE9_RESULTS.md](PHASE9_RESULTS.md). Audit: [audits/AVRAXE-PHASE9-AUDIT.md](audits/AVRAXE-PHASE9-AUDIT.md).

## P0 cognitive memory engine

| Requirement | Status | Evidence |
|---|---|---|
| Eight memory types | VERIFIED WORKING | working, episodic, semantic, procedural, preference and failure are kinds. Project memory uses `project_key`; organizational memory uses scope. `test/cognition.test.ts` |
| Seven epistemic statuses | VERIFIED WORKING | CHECK constraints: instruction is owner-only, a verified fact needs evidence |
| Provenance, temporal history, confidence, importance, scope, dependencies, verification, reinforcement | VERIFIED WORKING | Bitemporal versions plus `memory_state` and `memory_dependencies`. Provenance API test |
| Automatic ingestion (conversations, tool execution, coding sessions, corrections, objectives, failures, repository changes, observations, verified outcomes) | VERIFIED WORKING | Outbox → `agent_events` → queue. Conversations, executions, failures, corrections and verified outcomes are tested. Coding sessions are tested through MCP |
| Durable queues, deduplication, evidence validation, sensitive-data detection, governed promotion | VERIFIED WORKING | Leased queue with SKIP LOCKED, dedupe keys, near-duplicate reinforcement, redaction and blocking, injection quarantine |
| Untrusted content never becomes authoritative instruction | VERIFIED WORKING | DB constraint plus extraction rules. Injection text is quarantined as a claim |
| Scheduled dreaming and consolidation | VERIFIED WORKING | Nine real processing stages. Hourly schedule inside the worker |
| Intelligent decay with protection, retention policy and reversible archival | VERIFIED WORKING | Decay test covers protected classes and configured retention |
| Explicit forgetting | VERIFIED WORKING | Archive and restore by agent or operator. Erasure by owner |
| Provenance-aware deletion (summaries, embeddings, graph, snapshots, dependents, projections, no recreation) | VERIFIED WORKING | Erasure test. Backup and provider limits are documented |
| Do not equate retrieval frequency with value | VERIFIED WORKING | `value_score` uses credited outcomes and feedback, never access counts |

## ADOPT

| # | Item | Status | Notes |
|---|---|---|---|
| 1 | Evidence-linked procedural memory | VERIFIED WORKING | Every field of the procedure format is stored. Approval creates a procedural `verified_fact` |
| 2 | Original execution-trace verification | VERIFIED WORKING | Traces must be `VERIFIED_COMPLETE` with evidence from a verifier other than the approach. Re-verified at approval |
| 3 | Version-pinned context snapshots | VERIFIED WORKING | Each chat attempt records exact version IDs and a hash. Reproduction detects changes |
| 4 | Reproducible historical context | VERIFIED WORKING | Bitemporal `validAt`/`knownAt` recall plus snapshot reproduction |
| 5 | Portable agent memory interfaces | VERIFIED WORKING | `avraxe-memory-v1` export. Import re-enters records as external claims through ingestion |
| 6 | MCP-based knowledge access | VERIFIED WORKING | `avraxe operator-mcp`: recall, awareness, ingest, archive, provenance, propose_procedure. Real stdio client test |
| 7 | AGENTS.md interoperability | PARTIAL | Export (redacted) is verified. AGENTS.md import is not built |
| 8 | Governed cross-runtime knowledge sharing | VERIFIED WORKING (Claude Code, Codex) | Live authenticated runs in both directions. One client records through MCP, the other recalls a marker it never saw, and the database checks principals and authority. Hermes not exercised |
| 9 | Provenance-aware memory erasure | VERIFIED WORKING | See above |

## ADAPT

| # | Item | Status | Notes |
|---|---|---|---|
| 1 | Craft Sharing Protocol concepts | PARTIAL | Checked against the CSP 0.19.0 spec (github.com/craftsharingprotocol, Apache-2.0). Adopted: content-addressed procedure revisions, applicability, provenance chain, deprecation by retirement, owner-approved sharing. Not adopted: the CSP file format and wire protocol (no measured benefit yet) |
| 2 | Persistent awareness | VERIFIED WORKING | Projection over durable events. Survives reset and model change (test) |
| 3 | Event-derived cognitive state | VERIFIED WORKING | Pure reducer with replay check (`?verify=true`) |
| 4 | Causal reconstruction | VERIFIED WORKING | Provenance: causal chain, ingestion, executions, temporal history |
| 5 | Agent-managed memory | VERIFIED WORKING | Agents can ingest, archive, restore and propose. Erasure and approval stay with the owner |
| 6 | Memory applicability learning | PARTIAL | Outcome credit and procedure applicability are recorded. Retrieval does not yet use learned applicability |
| 7 | Memory-value scoring | PARTIAL | Before/after success, attempts and duration, with ≥3 runs each side. Token usage is recorded but not attributed to memories. Cost is not tracked |
| 8 | Hierarchical memory summaries | VERIFIED WORKING | Daily and per-project extractive summaries with evidence links. Summarizing summaries is not built |
| 9 | On-demand evidence expansion | VERIFIED WORKING | `GET …/memory/:mid/evidence` |
| 10 | Dependency-aware invalidation | VERIFIED WORKING | Erasure and poisoning repair follow derivation edges. Snapshots are invalidated |
| 11 | Topology-aware decay | VERIFIED WORKING | Strength includes relation-graph degree, a bounded term (`test/decay-strength.test.ts`). That test also found that retrieval count could saturate usefulness; fixed by giving it a separate small cap |
| 12 | Memory-poisoning detection and repair | VERIFIED WORKING | Injection quarantine at ingestion. The dream stage quarantines memories derived from poisoned sources |
| 13 | Failed-attempt recurrence prevention | VERIFIED WORKING | Failure patterns are surfaced in context before similar work |
| 14 | Lower-cost background inference | PARTIAL | Background processing is deterministic and uses no model calls, so it costs no inference. Model-assisted consolidation on a cheaper model is not built |

## P0 persistent awareness, retrieval, runtimes

| Requirement | Status | Evidence |
|---|---|---|
| Awareness projection survives crashes, restarts, context resets, provider changes, handoffs | VERIFIED WORKING | Rebuilt from the durable log. Deterministic reconstruction test. Not described as consciousness |
| ≥90% Recall@10 at 250k (BEIR SciFact) | MISSING | Best measured: 56.33% at 250k (HNSW) and 73.69% at 25k with cross-encoder rerank. HNSW matches exact search, so the ceiling is the embedding model and first-stage ranking |
| <500 ms p95 at 250k | PARTIAL | HNSW: balanced 528 ms and semantic-first 599 ms (exact: 2,524 and 3,978 ms). Dense 40 ms. The remaining tail is the lexical stage (621 ms alone) |
| Temporal retrieval (71.63% baseline) | MISSING | Reproduced at 71.63%. Window boost, event decomposition and windowed candidates gave no gain beyond noise. Cause measured: session dates are not event dates, and 71 of 84 misses never reach the candidate pool. Next step: ingestion-time event dating |
| No tenant or temporal regressions | VERIFIED WORKING | Scoping tests on the HNSW path. Bitemporal tests unchanged. LongMemEval non-temporal types unchanged |
| Answer correctness measured separately | MISSING | Needs a model judge and spending approval |
| Hermes, Claude Code, Codex unified (identity, sessions, auth, shared memory, objectives, streaming, cancellation, usage, artifacts, recovery, verification) | PARTIAL | Claude Code and Codex share governed memory live under one agent identity (verified). Identity, auth, objectives, cancellation, recovery and verification exist. Token usage is now recorded for model calls. Hermes planning is Codex's #16/#21 work. A delegated coding task with independent semantic verification has not been shown |

## P1

| Requirement | Status |
|---|---|
| Desktop devices bound to agent kernel capabilities | MISSING. The device contract exists (#19), but agent-bound credentials cannot command devices |
| Agent-owned workstations | MISSING. Host changes need owner authority |
| Git-backed knowledge | PARTIAL. AGENTS.md projection and repository-change ingestion exist. No git store |
| Proactive intelligence | MISSING |
| Communications (GPT-Live/Telnyx) | BLOCKED: no credentials. No acceptance claims made |
| Full OS interface | MISSING for the Phase 9 surfaces. The existing console is unchanged |
| Production readiness | PARTIAL. Loopback-only deployment is unchanged. No public exposure until domain, DNS, HTTPS and auth are verified |
