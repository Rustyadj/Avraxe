# Cognitive memory engine

The cognitive memory engine (Phase 9) builds on Sentinel's bitemporal memory graph. It does not replace it. Each memory remains an immutable version in `memory_versions`, with valid time and recorded time. Migration `015_cognitive_memory.sql` adds governance columns to those versions. It also adds mutable state tables beside the versions. Code is in `src/cognition/`.

## Memory model

| Field | Values | Rule |
|---|---|---|
| `kind` | working, episodic, semantic, procedural, preference, failure (+ project/organizational via scope and `project_key`) | Existing enum extended |
| `epistemic` | observation, claim, verified_fact, belief, hypothesis, experience, instruction | `instruction` requires `origin_trust = owner`; `verified_fact` requires `verified_task_id` (CHECK constraints) |
| `origin_trust` | owner, operator, agent, tool, external | Set from the writer's principal; never from content |
| `derivation` | original, summary, consolidation, pattern, lesson, import | Derived memories link to sources in `memory_dependencies` |
| `memory_state` | salience, access, injection, success/failure credit, archive, quarantine, dispute, protection | Mutable; the versions stay append-only |

A failed attempt is stored as kind `failure`. Before similar work, recall surfaces failures in a separate list, and the chat context labels it as "Known failed attempts".

## Pipeline

```
outbox (transactional) ─► agent_events (enriched, durable cursor) ─► memory_ingestion (deduped queue)
                                    │                                        │
                                    ▼                                        ▼
                           agent_awareness (projection)          extract ─► admit ─► memory_versions
```

- **Sources.**
  - Automatic: chat turns, verified and failed operations, blocked and completed objectives, corrections and recorded experiences.
  - Submitted through `POST /api/agents/:id/memory/ingest` or MCP `avraxe_memory_ingest`: conversation, tool_execution, coding_session, repository_change and agent_observation.
  - Only the kernel can produce verified outcomes.
- **Admission.**
  1. Secrets are redacted. Private keys are blocked outright, and the item is quarantined without its content.
  2. Content from non-owner sources is scanned for prompt injection, and any match is quarantined as a claim.
  3. Erased content is refused by hash tombstone.
  4. Exact or near duplicates (Jaccard ≥ 0.85) reinforce the existing memory rather than adding a new one.
  5. A verified outcome must cite an operation whose evidence passed independent verification.
- **Authority.** Imperatives become instructions only when the owner says them. The same text from anyone else, from a tool or from the web stays a claim. The assistant's replies are never stored as facts.

## Scheduled processing

`cognitiveTick` runs inside the execution worker every 15 s. It pumps events, processes ingestion, updates awareness and runs any leased due jobs. The dream job runs hourly and the decay job every 6 h, per agent. Both can be triggered with `POST /api/agents/:id/cognition/run`.

**Dream:**
1. Quarantine poisoned derived memories.
2. Consolidate duplicates. They are archived (reversible), not deleted.
3. Detect recurring-failure patterns.
4. Detect contradictions and record them as open questions.
5. Write daily and per-project summaries, each with evidence links.
6. Turn repeated verified outcomes into lessons.
7. Credit memories with the outcome of the work they were injected into.
8. Record procedure outcomes.
9. Reevaluate beliefs.

**Decay.** A memory's strength combines importance-weighted recency, verified usefulness and graph topology, minus harm. Retrieval count alone does not add value. Memories below their kind's threshold are archived. Archived memories can be restored.

These are never decayed: owner instructions, stated preferences, approved or verified procedures, important verified facts, high-importance memories and recurring-failure patterns.

Default retention (override per tenant in `memory_retention_policies`):

| Kind | Half-life | Minimum retention | Archive below |
|---|---:|---:|---:|
| working | 1 d | 1 d | 0.30 |
| episodic | 30 d | 14 d | 0.15 |
| failure | 120 d | 60 d | 0.10 |
| semantic | 180 d | 30 d | 0.10 |
| preference / procedural | 365 d | 90 d | 0.05 |

## Forgetting and erasure

Erasure, `POST …/memory/:mid/erase`, is owner-only and refused for agent-bound tokens. It covers the memory and the transitive closure of every memory derived from its text (summaries, consolidations, patterns, lessons). For that set it:

1. Blanks the content of every version and clears embeddings, fact keys and relations.
2. Removes provenance links.
3. Dismisses contradictions.
4. Invalidates context snapshots.
5. Retires dependent procedures.
6. Scrubs event and ingestion payloads.
7. Rebuilds the affected agents' awareness.
8. Writes a hash tombstone. Ingestion, import, observation and correction then refuse to write the same content again.

The tombstone stores no plaintext. Verify the result with `GET …/memory/erasures`.

**Limits:** erasure does not reach database backups, encrypted off-site copies, provider-side logs, or content already sent to model providers. Backups age out after 14 days locally and 30 days off-site by default; see [OPERATIONS.md](OPERATIONS.md).

## Persistent awareness

`agent_awareness` is a pure projection over `agent_events`. It holds goals, objectives, commitments, decisions, pending actions, blockers, open questions, recent verified observations, environment, relationships and workspace. It is updated incrementally under an advisory lock and survives restarts, context resets, model or provider changes and handoffs, because it is rebuilt from durable events and not from a model context. `GET …/awareness?verify=true` replays the log and compares canonical forms. `POST …/awareness/rebuild` reconstructs it from the log. It is an operational state model, not consciousness.

## Procedures

A procedure records:

- objective, preconditions and applicability
- strategy, evidence, failure modes and verification method
- version, dependencies, owner and usage outcomes

It is proposed with original verified execution traces: an operation in `VERIFIED_COMPLETE` with evidence from a different verifier. The owner approves it, and it then becomes procedural memory. A new version retires the previous one. `GET …/memory/value` compares success rate, attempts and duration before and after a procedure. It reports a value only when there are at least three runs on each side.

## Knowledge portability

- `GET …/memory/export` produces `avraxe-memory-v1`.
- `POST …/memory/import` re-enters records as external claims through ingestion, so imported content never becomes authoritative.
- `GET …/agents-md` renders a redacted AGENTS.md projection of instructions, preferences and approved procedures.
- `GET …/memory/:mid/provenance` returns the causal chain, ingestion record, executions and temporal history.
- `GET …/context-snapshots/:sid` reproduces the exact memory versions given to a model, with a hash check.

## Runtime access

Hermes, Claude Code and Codex reach the same governed store through `avraxe operator-mcp`. They use an agent-bound token and have these tools: recall, awareness, ingest, archive, provenance and propose_procedure. Erasure, procedure approval and quarantine release stay with the owner and are not exposed to runtimes.
