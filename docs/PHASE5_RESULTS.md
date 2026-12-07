# Phase 5 intelligence quality and execution

## Retrieval

Phase 5 evaluates one real model, BAAI BGE-small-en-v1.5, through an OpenAI-compatible loopback HTTP endpoint. Corpus vectors use Qdrant's quantized ONNX export, revision `aa8f8b060edb00e03bfdd08813a2949946c8ba55`. Evaluation uses FastEmbed 0.7.4, ONNX Runtime 1.32.0 and a 96-token model input limit. The model encodes passages without a prefix and encodes queries with the BGE retrieval instruction. The PostgreSQL corpus uses deterministic IDs from dataset document IDs. Embedded benchmarks evaluate 300 official SciFact test queries without fitting weights to their judgments. SciFact may have been exposed during public model development. [BGE model card](https://huggingface.co/BAAI/bge-small-en-v1.5) · [BEIR data manifest](https://github.com/beir-cellar/beir#beir-datasets)

The experiment compares lexical recall, equal-policy hybrid fusion, a semantic-first hybrid, and dense-only retrieval. Semantic-first lowers the two correlated lexical weights when the vector stage supplies enough separated candidates. Explicit identifiers, inferred or requested historical dates, and crowded distances retain the balanced policy. The default stays balanced. Set `AVRAXE_RETRIEVAL_PROFILE=semantic-first` with a configured embedding provider to opt in. `AVRAXE_EMBEDDING_QUERY_PREFIX` and `AVRAXE_EMBEDDING_PASSAGE_PREFIX` are optional. Changing the passage prefix selects a separate storage key. Old-format vectors remain available when reverting the configuration. Re-embedding a full existing corpus after a passage transform remains a separate migration concern.

This comparison follows research that treats sparse, dense, and fused ranking as separately measurable decisions. The temporal retrieval work supports continuing to preserve structured dates and original evidence, including when deciding where to apply semantic ranking. [The Fusion Tax](https://arxiv.org/abs/2610.30612) · [Chronos](https://arxiv.org/abs/2603.16862)

### Measured pilot

| 5,183 SciFact memories | Recall@5 | Recall@10 | MRR | p95 |
|---|---:|---:|---:|---:|
| Lexical | 63.37% | 70.40% | 0.544 | 88.99 ms |
| Balanced hybrid | 69.59% | 74.99% | 0.610 | 669.25 ms |
| Semantic-first hybrid | 70.61% | 79.08% | 0.616 | 563.33 ms |
| Dense only | 70.35% | 75.46% | 0.597 | 479.94 ms |

The benchmark uses a shared four-vCPU AMD EPYC 9354P host with 15.6 GiB RAM, PostgreSQL 16.10, pgvector 0.8.0, Node v22.23.5, and four concurrent requests. Pilot measurements overlapped corpus encoding. Timings include HTTP inference and repository ranking, while model loading and corpus ingestion are outside the timed queries. Each profile gets its own provider instance in the caller and a fresh query-embedding cache. Existing temporal intent rules remain active. Three of the 300 pilot queries yielded no authorized vector candidates.

### Fully embedded 25,000-memory comparison

| Profile | Recall@5 | Recall@10 | MRR | p95 |
|---|---:|---:|---:|---:|
| Lexical | 56.81% | 62.21% | 0.491 | 79.76 ms |
| Balanced hybrid | 63.09% | 68.33% | 0.553 | 404.69 ms |
| Semantic-first hybrid | 65.77% | 72.41% | 0.563 | 406.83 ms |
| Dense only | 64.68% | 71.79% | 0.566 | 329.53 ms |

Semantic-first led Recall@10 in both embedded experiments. At 25,000 it gained 10.21 percentage points over lexical and 4.08 over balanced hybrid. Dense-only gave up 0.62 points of Recall@10 in exchange for 77.30 ms lower p95 and a slightly higher MRR. The 90% recall target remains open. In this run all 25,000 memories had real vectors, encoding finished before queries started, and the provider ran with one ONNX thread. Corpus encoding took 727.6 seconds on the shared VPS. The larger sweep below measures lexical performance.

### Lexical scale sweep

| Memories | Recall@10 | MRR | p95 |
|---|---:|---:|---:|
| 25,000 | 62.21% | 0.491 | 133.76 ms |
| 100,000 | 55.64% | 0.449 | 408.32 ms |
| 250,000 | 52.64% | 0.430 | 692.17 ms |

The larger corpus includes real BEIR distractors from TREC-COVID, SciDocs, and FiQA in dataset order. The scale sweep ran alongside model encoding.

### Reproduce

Download and verify the same BEIR archives listed in [Phase 4 results](PHASE4_RESULTS.md). From the repository, create a disposable Python environment with `fastembed==0.7.4` and `onnxruntime==1.32.0`. Set `AVRAXE_TEST_DATABASE_URL` to a disposable PostgreSQL 16 server with pgvector 0.8.0 and at least 256 MiB Docker shared memory. The JavaScript benchmark creates and drops its own database. Corpus encoding takes minutes on this host and the benchmark excludes that time.

```sh
export HF_HUB_DISABLE_XET=1
python scripts/beir-local-encoder.py --cache-dir /tmp/avraxe-models \
  encode /tmp/avraxe-beir 25000 /tmp/avraxe-bge-25000.jsonl
python scripts/beir-local-encoder.py --cache-dir /tmp/avraxe-models --threads 1 serve 18755
```

In another terminal with the disposable database URL set, run the four measured profiles. Set `AVRAXE_BEIR_SIZES=5183` for the pilot or omit vector configuration to run the lexical 25,000, 100,000, and 250,000 sweep. A dense run at a larger size requires a real vector for every document in the corpus. The loader checks source IDs and vector dimensions.

```sh
AVRAXE_BEIR_DIR=/tmp/avraxe-beir AVRAXE_BEIR_SIZES=25000 \
  AVRAXE_BEIR_VECTORS=/tmp/avraxe-bge-25000.jsonl \
  AVRAXE_BEIR_EMBEDDING_URL=http://127.0.0.1:18755/v1/embeddings \
  node --experimental-strip-types scripts/benchmark-beir.ts
```

## Live broker and research evaluation

`scripts/evaluate-broker.ts` uses Claude Code's broker at infrastructure revision `e0a8aff`, the existing shell and browser images, an isolated broker namespace, and a disposable database. It binds the broker to loopback and removes its labeled test resources at completion.

```sh
AVRAXE_BROKER_CHECKOUT=/path/to/disposable-infrastructure-checkout \
  node --experimental-strip-types scripts/evaluate-broker.ts
```

Five kernel operations were submitted. All four expected successes had independently verified evidence. The unhealthy service was correctly blocked despite a successful liveness response, with three attempts and no verification evidence. The single expired worker claim was recovered. The first artifact verified in 1,167 ms including recovery and reassignment to a successor worker. A shell read of its SHA-256 agreed with the broker byte verification. The follow-up selected the independently verified strategy from prior history and a second agent completed a dependency-gated handoff. The persisted agent identity survived a model-setting change. This operation evaluation records a model-setting change and runs zero model inference calls.

A separate browser acceptance test exercised the existing broker transport directly. It filled and submitted a two-action form in network-disabled Chromium and checked the rendered result. The kernel's public repository capability discovered a real pgvector documentation file, recovered from an out-of-scope first strategy, and verified the exact evidence through the canonical Git blob endpoint. The test recorded source revision, blob ID, and digest. The five-operation acceptance suite used zero billable model API calls.

### Operator configuration

- `workspace.artifact.create` accepts `target` and UTF-8 `content` up to 4,000 bytes. `AVRAXE_WORKSPACE_ARTIFACT_GRANTS` is a JSON array of `{tenantId, agentId, id, workspace, file}` with a file basename. The kernel derives an agent-specific workspace and an operation-specific filename. Broker file creation is lease-fenced and independently re-read. Session IDs follow the broker's 24-hex contract.
- `research.repository.inspect` accepts `collection`, `query`, and an expected `quote`. `AVRAXE_REPOSITORY_COLLECTIONS` grants three scopes using `{tenantId, agentId, id, sources}`. Each source has `owner`, `repository`, a 40-hex commit `revision`, and optional `directory`. The kernel searches bounded public tree results, ranks filenames and checks candidate text against a fresh canonical blob read.
- The kernel requeues retryable discovery failures when unused avenues remain and a claim budget is available. Classified authorization failures and explicit provider refusals preserve their boundary. The pending operation API and agent-bound MCP tool expose work waiting for execution, verification or authorization.

### Integration handoff

An isolated trial merge with infrastructure PR #5 at `db31156` passed type checking and 69 tests after combining the startup options and build notes. Merge both the kernel's `retrievalProfile` and infrastructure's `isDraining` in `src/cli.ts`, and retain both sections in `docs/BUILD_STATE.md`. This check ran in a disposable worktree. [Infrastructure PR #5](https://github.com/Rustyadj/Avraxe/pull/5)

Open work includes real dense evaluation at 100,000 and 250,000, a learned cross-encoder, approximate index evaluation, multihop graph retrieval, and meeting the recall target. Kernel dispatch for general shell commands, browser workflows, desktop actions, and native external clients remains incomplete. The existing MCP stdio protocol is tested with an agent-bound client. Installed Hermes, Claude Code and Codex applications were outside the live evaluation. Repository discovery is scoped to granted public sources and explicit evidence criteria. Autonomous hypothesis generation and broad web research remain open.
