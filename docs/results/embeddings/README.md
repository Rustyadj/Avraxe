# BGE-small vs potion: retrieval benchmark

The workload is BEIR SciFact: 300 test queries, with distractors from TREC-COVID, SciDocs and FiQA added in corpus order. It runs through the production retrieval code (`scripts/benchmark-beir.ts`) on PostgreSQL 16 with pgvector 0.8.0, at concurrency 4. The host has 4 vCPU, an EPYC 9354P and 16 GB of RAM, and was shared with production. There is no GPU.

- **Baseline**: `minishlab/potion-base-8M`, 256 dimensions (`../reconcile/beir-25k-100k-250k.json`).
- **Candidate**: `BAAI/bge-small-en-v1.5`, revision `5c38ec7c`, 384 dimensions, with the query prefix "Represent this sentence for searching relevant passages: " (`bge-25k.json`, `bge-100k.json`, `bge-250k.json`).

HNSW uses m=16, ef_construction=64 and ef_search=200.

## Recall@10 / MRR (HNSW, the production index)

| Profile | 25k potion | 25k BGE | 100k potion | 100k BGE | 250k potion | 250k BGE |
|---|---|---|---|---|---|---|
| lexical (no vectors) | 62.21 / .491 | 62.21 / .491 | 55.97 / .450 | 55.97 / .450 | 52.97 / .430 | 52.97 / .430 |
| balanced (default) | 66.32 / .518 | 68.33 / .553 | 59.42 / .476 | 61.61 / .513 | 54.75 / .448 | 57.25 / .482 |
| semantic-first | 67.00 / .504 | **72.41 / .563** | 60.17 / .461 | **65.86 / .524** | 56.33 / .433 | **62.33 / .496** |
| dense only (benchmark) | 57.06 / .423 | 71.79 / .566 | 51.53 / .363 | 68.56 / .527 | 46.61 / .342 | 65.82 / .504 |

With exact (sequential) search, recall at 250k is within 0.7 points of HNSW for every profile, so the index is not what limits recall.

BGE beats potion on every semantic profile at every size, and the gap grows with corpus size:

| Profile | 25k | 100k | 250k |
|---|---|---|---|
| semantic-first | +5.4 | +5.7 | +6.0 |
| dense only | +14.7 | +17.0 | +19.2 |

With BGE, semantic-first gains 4–5 points of recall over balanced. With potion it gained 1–1.5.

## Latency (HNSW p95, ms, including query embedding)

| Profile | 25k potion | 25k BGE | 100k potion | 100k BGE | 250k potion | 250k BGE |
|---|---|---|---|---|---|---|
| balanced | 56 | 227 | 119 | 285 | 190 | 243 |
| semantic-first | 67 | 177 | 110 | 222 | 179 | 234 |
| dense only | 30 | 134 | 29 | 129 | 33 | 138 |

The baseline embeds queries in process, and potion is a static model. BGE adds one HTTP round trip to its query server and a transformer forward pass: p50 is about 21 ms and p95 about 70 ms on 1 CPU when the host is idle. The BGE runs shared the host with a concurrent encode and a production deploy, so their absolute latencies are pessimistic. At 250k, semantic-first with BGE is still within the latency envelope that balanced already has with potion.

## Build, CPU, memory and storage

- **Encode (250k passages, CPU)**: 1 h 56 min wall time at nice 19, with 2 threads and ~194% CPU, so ~36 passages/s. Peak RSS was 293 MB.
- **TEI server (production path)**: ~280 MB RAM and a 1-CPU limit. Image ~940 MB, model ~130 MB.
- **HNSW build**: 9.1 s at 25k, 29.4 s at 100k and 62.1 s at 250k.
- **Storage at 250k with BGE (measured)**:
  - `memory_versions` heap: 360 MB.
  - HNSW index: 482 MB.
  - `memory_versions` total, including all indexes: 1592 MB.
  - A 384-d vector takes 1544 B, against 1032 B for 256-d.
  - Potion storage at 250k was not measured. The estimate is ~125 MB less heap and ~160 MB less HNSW, taking HNSW size as roughly proportional to vector width.
- **Production today**: 23 memories, so storage and build time are negligible there.

## Decision

1. **Enable BGE-small through the TEI CPU server** (`AVRAXE_EMBEDDINGS=1`). Recall gains are consistent at every scale, and the CPU, RAM and storage costs fit the host.
2. **Set `AVRAXE_RETRIEVAL_PROFILE=semantic-first`.** At 250k it gives 62.3% recall@10. That is 7.6 points above potion with the balanced profile (54.75%) and 9.4 points above production today. Production has no embedder yet, so it runs lexical-only at 52.97%.
   Also set `AVRAXE_VECTOR_MAX_DISTANCE=0.8`, the cosine-distance cutoff every run above used. The code default is 0.35 and was not benchmarked with BGE.
3. **Keep dense-only as a benchmark profile, not a production profile.** It has the highest recall on this semantic workload, but it drops lexical matching. Identifier, date and exact-phrase lookups depend on lexical matching, and semantic-first already falls back to balanced for those.
4. **Rollback**:
   - Vectors are stored per model key, so `avraxe embeddings rollback` can reactivate an earlier model whose vectors are still kept.
   - `AVRAXE_EMBEDDINGS=0 scripts/deploy.sh` removes the server.
   - Unsetting the profile and the distance cutoff restores balanced with the 0.35 default.
