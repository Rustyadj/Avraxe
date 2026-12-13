# Phase 9 results

_2026-12-13. Branch `claude/phase9-cognitive-engine` on `ebc371b`. Raw outputs are in [results/phase9](results/phase9)._

## Tests

- **Full suite:** `npm test` passed 105/105 on disposable PostgreSQL 16.10 with pgvector 0.8.0: 88 tests from main plus 17 new. `npm run typecheck` is clean.
- **Cognitive engine** (`test/cognition.test.ts`, 9 tests):
  - Ingestion authority, secret redaction and blocking, injection quarantine.
  - Verified-outcome evidence, recurring-failure patterns surfaced before similar work.
  - Dreaming: consolidation, summaries with evidence, contradictions.
  - Decay with protections and retention.
  - Cascading erasure without recreation.
  - Awareness reconstruction after reset and model change.
  - Evidence-linked procedures with pinned revision digests.
  - Export and import as external claims.
- **Retrieval:**
  - The HNSW path matches the exact path's results and scoping.
  - An invalid index is rebuilt rather than skipped.
  - Reranking and its fallback.
  - Event-time parsing.
- **Upgrade:** a populated database through 014 migrates through 015 (#21) and 016, and pre-existing memories stay retrievable.
- **HTTP and MCP:** role checks on cognitive routes. MCP memory tools across three stdio sessions sharing one agent identity.

## Live runtimes (authenticated clients)

`scripts/evaluate-cross-runtime-memory.ts` was run with the installed, already-authenticated Claude Code 2.1.346 and Codex CLI 0.177.4 against a disposable service:

1. One client records a coding session through `avraxe_memory_ingest`. A random marker exists only in that client's prompt.
2. The other client must find the marker through `avraxe_memory_recall` and report it.
3. The database independently checks the submitting principals, promotion, origin trust (`agent`), and that no instruction was created.

| Direction | Verified | Writer | Reader |
|---|---|---|---|
| Claude Code → Codex | yes | 5.7 s, reported cost $0.064 | 14.4 s; used `avraxe_memory_recall` and `avraxe_memory_ingest` |
| Codex → Claude Code | yes | 12.1 s; used `avraxe_memory_ingest` | 8.8 s, reported cost $0.042 |

Claude Code's JSON output does not list the MCP tools it called; the database checks are the evidence. Hermes was not exercised here: its planning protocol is Codex's #16/#21 line of work. No delegated coding task with independent semantic verification was run in this phase.

## Retrieval at scale (BEIR)

Workload:
- **Queries:** all 300 held-out SciFact test queries, four concurrent.
- **Distractors:** TREC-COVID, SciDocs and FiQA, in corpus order.
- **Embeddings:** real `minishlab/potion-base-8M` vectors (256-d), encoded in 77 s for 250,000 documents and served from a loopback endpoint.
- **Host:** PostgreSQL 16.10 and pgvector 0.8.0 on the shared 4-vCPU EPYC host. Codex's Hermes evaluations and production traffic ran on the same host during the session.
- Timing includes query inference.

Exact-search recall reproduces Phase 6 to the hundredth at every size (62.21/66.32/67.00%, 55.64/59.42/60.50%, 52.64/54.75/57.33%), so the comparison is matched.

| Memories | Profile | Exact Recall@10 / p95 | HNSW Recall@10 / p95 |
|---:|---|---:|---:|
| 25,000 | balanced | 66.32% / 308 ms | 66.32% / 99 ms |
| 25,000 | semantic-first | 67.00% / 401 ms | 67.00% / 98 ms |
| 25,000 | dense | 57.39% / 252 ms | 57.06% / 25 ms |
| 100,000 | balanced | 59.42% / 954 ms | 59.42% / 352 ms |
| 100,000 | semantic-first | 60.50% / 934 ms | 59.50% / 319 ms |
| 100,000 | dense | 52.19% / 1,176 ms | 51.03% / 33 ms |
| 250,000 | lexical | 52.64% / 621 ms | (not vector) |
| 250,000 | balanced | 54.75% / 2,524 ms | **54.75% / 528 ms** |
| 250,000 | semantic-first | 57.33% / 3,978 ms | **56.33% / 599 ms** |
| 250,000 | dense | 47.94% / 1,989 ms | 46.44% / 40 ms |

HNSW settings: m=16, ef_construction=64, `ef_search=200`, `iterative_scan=relaxed_order`, `max_scan_tuples=40000`. The partial expression index is scoped to the embedding model. The index build took 46 s at 250,000 memories.

**What this establishes:**
- **Latency.** HNSW cuts hybrid p95 at 250,000 by 4.8× (balanced) and 6.6× (semantic-first), and dense p95 by 50×. It costs 0–1.5 points of Recall@10.
- **The 500 ms target is missed narrowly** at 250,000: 528 ms and 599 ms. The remaining tail is the lexical full-text stage, whose own p95 is 621 ms at that size, while dense HNSW alone is 40 ms. The next step is bounding the broad OR-query ranking.
- **The 90% Recall@10 target is not met.** HNSW matches exact search, so the ceiling is the embedding model and first-stage ranking (BGE-small reached 72.41% at 25,000 in Phase 8). Reranking raises it to 73.69% at 25,000 at an unusable CPU latency (below). None of the measured configurations approaches 90% on this corpus.

### Cross-encoder reranking (25,000)

Setup:
- Second stage: `Xenova/ms-marco-MiniLM-L-6-v2` (fastembed ONNX, 3 threads) behind the loopback `/v1/rerank` endpoint.
- Input: the top 30 fused HNSW candidates, with fused rank kept as a small prior.
- Run on the same 25,000-memory load with all 300 queries ([raw](results/phase9/beir-25k-hnsw-rerank.json)).

| Profile | Recall@10 (HNSW) | Recall@10 (+ rerank) | MRR | p95 |
|---|---:|---:|---:|---:|
| Balanced | 66.32% | **72.11%** | 0.520 → 0.582 | 99 ms → 9,009 ms |
| Semantic-first | 67.00% | **73.69%** | 0.505 → 0.584 | 98 ms → 8,917 ms |

Reranking is the only experiment this phase that raised Recall@10 materially (+5.8 and +6.7 points). It is not usable on this host: one CPU-bound inference process serializes four concurrent queries, and each scores 30 passages of up to 2,000 characters. Shipping it would need a GPU or a dedicated inference host, shorter passages or a smaller depth, and a fresh measurement. It is available behind the `reranker` option, off unless configured. It was not run at 100,000 or 250,000 because of the serialized latency.

## Temporal evidence retrieval (LongMemEval-S, full)

The full run covered all **470 answerable cases** (140,640 passage windows, cleaned dataset SHA-256 `d6f21ea9…c442`). Each history was scoped to its own agent, with the question date as valid time. It scored the first ten distinct evidence sessions from up to 80 passages. "Baseline" disables event reasoning; both variants ran on the same load ([raw](results/phase9/longmemeval-full.json)).

| Profile | Recall@10 | Temporal | Multi-session | Knowledge update | Preference | p95 |
|---|---:|---:|---:|---:|---:|---:|
| Lexical, baseline | 89.33% | 70.45% | 92.89% | 98.61% | 90.00% | 60 ms |
| Lexical, event reasoning | 89.26% | 70.17% | 92.89% | 98.61% | 90.00% | 71 ms |
| Balanced, baseline | 90.80% | **71.63%** | 96.53% | 98.61% | 93.33% | 68 ms |
| Balanced, event reasoning | 91.01% | 72.41% | 96.53% | 98.61% | 93.33% | 81 ms |
| Dense, baseline | 90.02% | 71.98% | 97.25% | 97.22% | 86.67% | 16 ms |
| Dense, event reasoning | 89.90% | 71.56% | 97.25% | 97.22% | 86.67% | 23 ms |

The baseline reproduces the Phase 8 temporal figure, 71.63%. **Three temporal approaches failed to improve it beyond noise.** Memory IDs are random per load, so tie-breaking moves about one gold session between runs. Cases the change cannot affect moved 2 points between two runs.

1. **Relative-time window boost.** "5 days ago", "last Saturday" and "in March and April" resolve to a valid-time window anchored at the question, and in-window candidates gain a ranked signal.
2. **Event decomposition.** "Which came first, A or B" and "how long had I been X when I Y" retrieve each event separately and interleave the results. (A first version also split "relationship between A and B" and was corrected before the reported run.)
3. **Windowed candidate generation.** A second retrieval was restricted to the window.

The per-case diagnosis (balanced, temporal, n=127) shows why:
- 71 of 84 missed gold sessions never enter the 80-passage candidate pool. Only 13 are in the pool but ranked out of the top ten, so reranking or boosting inside the pool has little to recover.
- Only 27 of 58 gold sessions for window questions are dated inside the window. A session's date is when the user spoke. The evidence is often an earlier session describing a comparable event, or a later session describing this one.

**Decision:** event reasoning ships off by default (`eventReasoning: true` opts in), and the windowed pass was removed. The promising next step is ingestion-time event dating: resolve dates and relative expressions inside each passage against that session's date, store them as event times, and filter on event time rather than record time. This is not built.

## Failed and partial experiments

| Experiment | Result |
|---|---|
| First 250,000 run | Failed: the disposable PostgreSQL container's 64 MB `/dev/shm` was exhausted by the parallel index build. The container was recreated with 1 GB |
| Second 250,000 run, HNSW stage | Failed: the concurrent index build outlasted the pool's 30 s statement timeout. **Product bug, fixed:** builds now run on their own session without the timeout, and an INVALID index left by an interrupted build is rebuilt |
| HNSW path before this phase | Failed with `42P18` on every approximate query because of unreferenced parameters. It was never exercised by tests. Fixed with a regression test |
| Event decomposition, first version | "Relationship between A and B" was split into two events (4/300 SciFact queries, 4 LongMemEval questions). Gated to order and duration questions, and the LongMemEval run was restarted on the corrected code. The 250,000 BEIR results above were unaffected: they match Phase 6 exactly |
| Temporal: window boost, decomposition, windowed candidates | No gain beyond noise (see above). Event reasoning is off by default |
| Concurrent test run during benchmark load | Outbox-based tests saw no events while bulk load transactions held back the cluster-wide snapshot. Reproduced at `origin/main`, so environmental. The production consequence is noted in the audit |

## Not done

- Answer correctness on LongMemEval (needs a model judge and spending approval).
- Graph-guided and hierarchical retrieval, embedding-model migration, and context compression were not evaluated in this phase.
