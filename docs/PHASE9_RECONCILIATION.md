# Phase 9 reconciliation with Phase 10–11 main

_2026-12-13. Branch `claude/reconcile-phase9` on main `721f91b` (Phase 11, #24–#26). Raw outputs are in [results/reconcile](results/reconcile)._

Phase 9 (`claude/phase9-cognitive-engine`, draft #23) was written on `ebc371b`. Codex then merged and deployed Phase 10 and Phase 11, including 016 (the cognitive memory schema, from #23's first commits), 017 and 018. This branch ports the rest of Phase 9 onto that main without replacing Codex's work.

## What was reconciled

| Phase 9 change | On this branch |
|---|---|
| Event-time reasoning, decomposition, optional reranker | Cherry-picked. Event reasoning stays **off by default** (opt-in `eventReasoning`) |
| HNSW build on its own session, invalid-index rebuild | Cherry-picked. Main's exact fallback when an approximate scan returns no semantic match (Codex, Phase 10) is kept |
| Decay: retrieval count no longer saturates usefulness | Cherry-picked |
| Cross-runtime memory evaluation | Cherry-picked |
| Phase 9 schema additions (usage, revision digest) | **Not** edited into deployed 016. New additive migration `019_usage_and_event_times` |
| Event-time extraction | New in reconciliation. Evidence-linked, stored in `memory_event_times`, backfilled by the cognitive worker, erased with the memory |
| Lexical tail latency | New in reconciliation. Minimum-should-match tier before the any-term fallback |

Codex's Phase 11 areas were not modified: agent provisioning, operator console, workstations, CSP procedure documents (`craft.ts`), Git projection receipts (`git-knowledge.ts`), communications (018), deploy scripts.

## Migration integrity

- **Numbering.** Main deployed 017 and 018, so the reconciliation migration is 019. It was 018 while main had 016 only.
- **Additive only:** `tasks.input_tokens/output_tokens/cost_usd`, `procedures.revision_digest`, `memory_event_times`, `memory_event_scans`. No existing column, constraint or row is changed.
- **Upgrade test** (`test/upgrade.test.ts`) starts from a populated 001–018 history, the deployed release. It checks:
  - 019 is the only pending migration, and a second run applies nothing.
  - Existing tasks keep their output; usage stays NULL instead of being guessed.
  - Existing memories stay retrievable. The backfill dates only the memory with a stated date, and records a scan for both.
  - An edited, already-applied migration (016) is refused by checksum.
- **Backward compatibility.** Procedure revisions proposed before 019 have no digest. The current content is pinned when they are next decided, and a stored row that no longer matches its digest is refused.

## Tests

`npm test`: **113/113 pass** on disposable PostgreSQL 16.10 + pgvector 0.8.0. `npm run typecheck` is clean.

Coverage of the properties this phase had to keep:

| Property | Tests |
|---|---|
| Temporal retrieval | bitemporal correction; point-in-time and prior-state cues; relative-reference windows; event-time candidates |
| Contradiction detection | observation consolidation with contradictions requiring correction; prose contradiction pairs; dreaming records contradictions as open questions |
| Consolidation | dreaming consolidates duplicates reversibly and summarises with evidence |
| Forgetting | decay archives stale low-value memory and protects instructions and preferences; erasure cascades (including event times) and cannot be recreated |
| Provenance | cycle records provenance; Phase 10 upgrade backfills it; procedures require original verified execution traces |
| Tenant isolation | indexed, semantic-first, HNSW and event-time candidates stay scoped to agent and tenant; cross-tenant access looks like absence |
| Procedure reuse | verified strategy reuse cuts attempts from three to one; owner approval with pinned digests; live delegated coding below |

## Retrieval at scale (BEIR)

Same workload as [Phase 9](PHASE9_RESULTS.md): 300 SciFact test queries, four concurrent, with TREC-COVID, SciDocs and FiQA distractors and `potion-base-8M` vectors. Raw: [beir-25k-100k-250k.json](results/reconcile/beir-25k-100k-250k.json). The baseline is the Phase 9 run on the same host.

Recall@10 / p95:

| Memories | Profile | Index | Phase 9 | Reconciled |
|---:|---|---|---:|---:|
| 25,000 | lexical | exact | 62.21% / 82 ms | 62.21% / **48 ms** |
| 25,000 | balanced | HNSW | 66.32% / 99 ms | 66.32% / **56 ms** |
| 25,000 | semantic-first | HNSW | 67.00% / 98 ms | 67.00% / **67 ms** |
| 100,000 | lexical | exact | 55.64% / 362 ms | **55.97%** / **91 ms** |
| 100,000 | balanced | HNSW | 59.42% / 352 ms | 59.42% / **119 ms** |
| 100,000 | semantic-first | HNSW | 59.50% / 319 ms | **60.17%** / **110 ms** |
| 250,000 | lexical | exact | 52.64% / 621 ms | **52.97%** / **156 ms** |
| 250,000 | balanced | exact | 54.75% / 2,524 ms | 54.75% / 1,671 ms |
| 250,000 | balanced | HNSW | 54.75% / 528 ms | 54.75% / **190 ms** |
| 250,000 | semantic-first | HNSW | 56.33% / 599 ms | 56.33% / **179 ms** |
| 250,000 | dense | HNSW | 46.44% / 40 ms | 46.61% / 33 ms |

**What this establishes:**
- **The 500 ms target at 250,000 is now met** by both hybrid profiles (190 and 179 ms), down from 528 and 599 ms.
- **Cause.** The any-term full-text match on common words reached 95k rows at 250k and ranked each of them. The two-term tier caps that at about 5k rows for the same query. Any-term remains the fallback when fewer than 20 rows match.
- **No recall was lost** at any size or profile. Lexical recall rose slightly at 100k and 250k because broad matches no longer crowd out the candidates that match more terms.
- Exact (non-HNSW) hybrid timings depend on host load: Codex's evaluations and production share the 4 vCPUs. The HNSW rows are the deployed path.

## Temporal reasoning (LongMemEval-S, 470 cases)

Raw: [longmemeval-full-events.json](results/reconcile/longmemeval-full-events.json). Evidence Recall@10 / p95; "baseline" means event reasoning off.

| Profile | Baseline | With event-time candidates |
|---|---:|---:|
| balanced, overall | 90.75% / 73 ms | **91.71%** / 89 ms |
| balanced, temporal-reasoning | 71.23% | **74.02%** |
| lexical, overall | 89.23% / 73 ms | 89.55% / 80 ms |
| dense, overall | 90.02% / 16 ms | 90.01% / 45 ms |

Event times extracted at ingestion fix what the Phase 9 query-side windows could not. Session dates are when the user spoke, not when events happened. The gain is about +2.8 points on temporal questions for +16 ms p95. It stays opt-in until it is measured on production-shaped data.

**Answer correctness** (sample: 60 cases, 20 each of multi-session, temporal and knowledge-update). Authenticated `claude:haiku` reader, deterministic containment scoring:
- 46.7% baseline, 45.0% with events: no measurable difference at n=60.
- Reported cost $0.11.
- Raw: [longmemeval-answers-sample.json](results/reconcile/longmemeval-answers-sample.json).

## Delegated coding with procedure reuse (live, authenticated clients)

`scripts/evaluate-delegated-coding.ts` ran Claude Code and Codex. In each case:
1. The client recalls project knowledge.
2. It implements a change in an isolated git worktree.
3. Held-out tests and a diff policy verify the change independently.
4. The verified run becomes an evidence-linked procedure, which the owner approves.
5. A second session retrieves the procedure and completes a related change.

Both clients passed both sessions on the first submission. Raw: [delegated-coding-claude.json](results/reconcile/delegated-coding-claude.json), [delegated-coding-codex.json](results/reconcile/delegated-coding-codex.json).

## Recall investigation

Approaches considered for higher recall without giving up latency or historical accuracy:

1. **Fusion constants** (measured). A sweep of the RRF constant and the per-signal candidate depth at 25,000 memories, HNSW. Raw: [fusion-sweep-25k.log](results/reconcile/fusion-sweep-25k.log).

   | RRF_K | Candidates | balanced R@10 / p95 | semantic-first R@10 / p95 |
   |---:|---:|---:|---:|
   | **20** | **80** (current) | **66.32% / 70 ms** | **66.67% / 58 ms** |
   | 60 | 80 | 66.05% / 67 ms | 66.38% / 67 ms |
   | 20 | 120 | 65.98% / 109 ms | 66.67% / 166 ms |
   | 40 | 120 | 65.32% / 86 ms | 66.07% / 79 ms |

   No variant beat the current constants. A deeper candidate pool added 40–110 ms p95 and lost recall in the balanced profile. The defaults are unchanged.
2. **Cross-encoder reranking** (measured in Phase 9). +6 points at 25k, but 9 s p95 on CPU. It stays an optional endpoint.
3. **Event-time candidates** (measured above). +2.8 points on temporal questions for +16 ms p95. Opt-in.
4. **Stronger embedding model** (not run in this phase). BGE-small reached 72.41% at 25k in Phase 8, against 66.32% with potion. This is the largest available gain. It needs a re-embedding migration for existing memories and roughly 10x encoder cost. HNSW is model-scoped, so both models can coexist during a migration. Recommended as the next recall step.

Historical accuracy is unaffected by all of the above: bitemporal visibility filters run before ranking.

## Not done

- The 90% BEIR Recall@10 target is not met. The ceiling is the embedding model and first-stage ranking, not the index (HNSW matches exact). An embedding-model migration (BGE-small reached 72.41% at 25k in Phase 8) needs a re-embedding plan for production memories.
- Cross-encoder reranking: +6 points at 25k, but 9 s p95 on this CPU. Not enabled.
