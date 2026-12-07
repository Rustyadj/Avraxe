# Phase 4 operational intelligence

## Retrieval benchmark

The benchmark uses all 300 judged SciFact test queries and preserves the full SciFact corpus at each size. TREC-COVID, SciDocs, and FiQA supply real distractors in their published corpus order. These are educational and scientific retrieval documents, with financial documents filling the final scale. The run is a lexical evaluation with the same production recall entry point and no cached retrieval results. There is no live embedding model or production data in this experiment.

| Search profile | Memories | Recall@5 | Recall@10 | MRR | p95 |
|---|---:|---:|---:|---:|---:|
| Phase 3 lexical, `69de900` | 25,000 | 60.69% | 63.96% | 0.513 | 9,275.58 ms |
| Phase 4 lexical, `ef73ee2` | 25,000 | 57.47% | 62.21% | 0.492 | 88.20 ms |
| Phase 4 lexical | 100,000 | 51.19% | 56.31% | 0.451 | 292.42 ms |
| Phase 4 lexical | 250,000 | 48.53% | 52.81% | 0.431 | 670.56 ms |

On the same held-out 25,000-memory dataset, Phase 4 reduced latency and lost 1.75 percentage points of Recall@10. The quality target was missed at all sizes. The latency target was reached at the first two sizes. The scale run used a VPS with four visible AMD EPYC 9354P vCPUs and 15.6 GiB RAM, Node v22.23.5, PostgreSQL 16.10, pgvector 0.8.0, and four concurrent queries. The host was shared during measurement, including with the baseline process. The Phase 3 baseline ran on PostgreSQL 16.14 and pgvector 0.8.5 on that host. Times include application and database work after ingestion and vacuum. Setup is excluded. Abstracts and titles are joined and capped at 2,000 characters. Unjudged comparisons remain unjudged in the source dataset. A judged hit means the returned document ID is among the positive relevance judgments for that query.

Download and checksum the public archives using the BEIR manifest. [BEIR datasets](https://github.com/beir-cellar/beir#beir-datasets)

```sh
mkdir -p /tmp/avraxe-beir
cd /tmp/avraxe-beir
for dataset in scifact trec-covid scidocs fiqa; do
  curl -fLSs "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/$dataset.zip" -o "$dataset.zip"
done
md5sum -c <<'CHECKSUMS'
5f7d1de60b170fc8027bb7898e2efca1  scifact.zip
ce62140cb23feb9becf6270d0d1fe6d1  trec-covid.zip
38121350fc3a4d2f48850f6aff52e4a9  scidocs.zip
17918ed23cd04fb15047f73e6c3bd9d9  fiqa.zip
CHECKSUMS
for dataset in scifact trec-covid scidocs fiqa; do unzip -oq "$dataset.zip"; done
```

From the repository, use a disposable PostgreSQL server with pgvector and at least 256 MiB Docker shared memory for the benchmark. Set `AVRAXE_TEST_DATABASE_URL` to its administrative connection URL. The script creates and removes a temporary database.

```sh
AVRAXE_BEIR_DIR=/tmp/avraxe-beir node --experimental-strip-types scripts/benchmark-beir.ts
AVRAXE_BENCH_DISTRACTORS=25000 AVRAXE_BENCH_CONCURRENCY=4 AVRAXE_BENCH_PASSES=2 \
  AVRAXE_BENCH_PROFILE=operational npm run -s benchmark:memory
```

For a comparison against Phase 3 on the same data, copy only `scripts/benchmark-beir.ts` into the `scripts` directory of a disposable PR #3 checkout and set `AVRAXE_BEIR_SIZES=25000` on the command. The script then imports that revision's recall implementation.

## Earlier operational fixture

The earlier 25,024-memory scenario was rerun with its original 36 queries, four-way concurrency, and two timed passes. Hybrid mode in this fixture uses the same deterministic concept vectors in both revisions.

| Revision | Mode | Recall@10 | MRR | p95 |
|---|---|---:|---:|---:|
| Phase 3, `69de900` | Lexical | 61.11% | 1.000 | 2,330.44 ms |
| Phase 4, `ef73ee2` | Lexical | 55.56% | 1.000 | 328.87 ms |
| Phase 3, `69de900` | Hybrid | 61.11% | 0.833 | 2,465.37 ms |
| Phase 4, `ef73ee2` | Hybrid | 55.56% | 1.000 | 178.15 ms |

The faster path loses recall on this regression fixture. The first relevant result improved in hybrid mode, but the second relevant item falls out of the top ten more often. Structured contradictions scored 24/24, temporal checks 36/36, and cross-session continuity 12/12 on both revisions. The Phase 3 rerun used PostgreSQL 16.14 and pgvector 0.8.5. The Phase 4 rerun used the CI-pinned PostgreSQL 16.10 and pgvector 0.8.0 image. Both ran on the same shared host under variable load, which limits the precision of the latency comparison.

## Operator contracts

- `POST /api/operations/assign` accepts an ordinary Take the Wheel request with a required idempotency key and chooses an enabled agent in the calling owner's tenant. It filters by the exact capability grant and ranks eligible agents by load and independently verified history. Use the existing agent-specific route for thread-bound requests.
- `dependsOn` accepts up to 32 previously created operation IDs on either operation submit route. The kernel stores edges in the same transaction as the child. An owner can link work across agents in the same tenant. A child is claimable once every prerequisite is independently verified. A failed or cancelled prerequisite blocks its descendants. The queue can dispatch unrelated work concurrently through multiple workers.
- `workspace.file.verify` reads an existing isolated session via Claude Code's broker `GET /v1/sessions`, `GET /v1/sessions/{id}`, and `GET /v1/sessions/{id}/files`. The kernel verifies the session's tenant, agent, and workspace and compares the file's digest with the explicitly supplied expected SHA-256. It stores proof without file contents. Configure `AVRAXE_WORKSPACE_READ_GRANTS` as an array of `{tenantId, agentId, id, workspace, file}` records together with the broker's existing `AVRAXE_SANDBOX_URL` and `AVRAXE_SANDBOX_TOKEN_FILE` or `AVRAXE_SANDBOX_TOKEN`. The broker seam follows the infrastructure checkout at `00b8547`. Regression tests exercise the HTTP contract with a loopback fixture. Live broker acceptance remains pending.
- `research.verify_quote` accepts a collection ID and quotation. Operators configure `AVRAXE_RESEARCH_COLLECTIONS` with `{tenantId, agentId, id, sources, corroboration}`. Three configured HTTPS text sources are alternatives. A distinct corroboration URL on a separate origin supplies independent readback. The proof establishes that the same quotation appeared in both source bodies and records their URLs and SHA-256 digests.
- The strategy learner groups outcomes by tenant, agent, capability, and configured target or collection when available. It records observed failure codes and ranks strategies using verified outcomes. Existing promotion into governed procedural memory remains owner-controlled.

Migration 009 builds a stored full-text projection on existing memory versions. PostgreSQL takes a table lock while adding it, so measure the migration duration with a representative staging copy before a live rollout. Vector distance is evaluated exactly under tenant, scope, embedding-model, dimension, and temporal filters. Filtered approximate nearest-neighbor search, learned reranking, better large-corpus recall, and dense-model testing on held-out data remain open.

The delegation implementation covers kernel-owned durable operations and their dependencies. External agent message transport, agent liveness handoff, generalized scheduler conflict detection, and shell, browser, desktop, or external runtime dispatch remain open. Research is configuration-scoped quotation corroboration. Open-ended search, source-quality assessment, semantic disagreement analysis, and automatic hypothesis formation remain open. Prose contradiction detection covers explicit polarity and disjoint quantitative intervals across equivalent units, with no general natural language inference model.
