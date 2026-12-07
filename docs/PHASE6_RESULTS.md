# Phase 6 live operations and evaluation

## Integration

Infrastructure PR #5 merged as `37e39f1`. This branch uses that published revision as its base, brings forward the intelligence changes from PR #6, and keeps both API draining and the selected retrieval profile. The broker interface accepts both the older 24-hex session identifiers and published UUID session identifiers. The shell and Chromium tests below reran against the published broker. The Compose application environment passes the optional capability grants to both the API and worker. The existing broker owns process execution and sandbox isolation. [Infrastructure PR #5](https://github.com/Rustyadj/Avraxe/pull/5) · [Intelligence PR #6](https://github.com/Rustyadj/Avraxe/pull/6)

## Kernel acceptance

```sh
node --experimental-strip-types scripts/evaluate-broker.ts
```

Set `AVRAXE_TEST_DATABASE_URL` to a disposable pgvector PostgreSQL database server. The evaluator starts a loopback broker backed by disposable Docker sessions and expects the existing Avraxe shell and Chromium images plus `node:22-bookworm-slim` for the service fixture. It uses a random project namespace and removes its containers and volumes. The application worker dispatches every scored operation through the real task state machine.

| Scenario | Measured outcome |
|---|---|
| File creation and readback | Verified in 428 ms including recovery of an expired worker claim |
| Shell artifact inspection | Verified after a deliberately stopped shell session failed. Three approaches researched and two attempted. The alternate shell execution took 94 ms. |
| Chromium artifact interaction | Verified real browser input and button interaction. Broker execution took 1,204 ms. |
| Public site | Independently verified the heading of IANA's example domains documentation after Chromium rendered the live HTML snapshot. A fresh network read corroborated the quoted text and document digest. |
| Public web research | Discovered the upstream pgvector repository through GitHub search and confirmed identity through its canonical API. Follow-on documentation discovery verified the Git blob. |
| Erroneous liveness | A degraded service was correctly blocked despite its successful liveness response. |
| Repair | Restored a deliberately broken service in a disposable container. The original health check and restore action failed. Reconciliation repaired its configuration and the independent acceptance endpoint and readiness check succeeded. |
| Interrupted work and learning | Recovered one expired claim, changed the stored model setting without changing agent identity, reused the prior verified strategy, and completed a dependency-gated handoff. |
| Proactive work | A persisted recurring authorization created a historical-memory verification operation through a normal worker tick. |

Ten of eleven operations completed with independent evidence. The remaining operation was the intentionally unhealthy service check. The evaluator prints broker audit IDs, elapsed time, recovery attempts and verification records. Shell execution uses fixed inspection programs, while browser page discovery uses a granted exact HTTPS URL and a network-disabled Chromium session with scripts and third-party requests blocked.

## Native MCP

```sh
node --experimental-strip-types scripts/evaluate-native-mcp.ts codex claude
```

Run only with authorized, already authenticated clients and a disposable database. The harness starts the same HTTP API, worker and agent-bound MCP transport. It supplies settings for the test process and delegates an inbox objective to retrieve a historical marker and submit a verified memory capture. It checks the committing principal and re-reads stored evidence. Codex's test config enables approval for the one governed publishing tool while leaving the shell tool disabled. The protocol accepts a serialized object alternative for native clients with strict nested argument schemas.

| Native client | Result | Time | Usage |
|---|---|---:|---|
| Claude Code | Verified historical recall and capture | 18.75 s | 1,249 output tokens, client-reported usage cost USD 0.08852 |
| Codex | Verified historical recall and capture | 18.14 s | 115,035 input tokens including 97,792 cached and 412 output tokens, dollar cost unavailable |

Codex's earlier two runs completed the CLI turn but produced no committed capture. Those runs received no completion credit. The successful run used the documented per-tool approval for the exact test action. The native acceptance covers governed delegated data work. A delegated coding task with independent semantic code verification, native Hermes acceptance, and reconnecting an interrupted native client session remain open.

## Memory

The full-scale BEIR comparison uses real `minishlab/potion-base-8M` vectors from model revision `bf8b056651a2c21b8d2565580b8569da283cab23`, Model2Vec 0.12.1, and an OpenAI-compatible loopback HTTP endpoint. The run evaluated all 300 held-out SciFact queries with four concurrent requests. Retrieval reached PostgreSQL 16.10 with pgvector 0.8.0 on a shared four-vCPU AMD EPYC 9354P host. Encoding all 250,000 documents took 53.1 seconds. Retrieval timing includes inference and database ranking.

| Memories | Lexical Recall@10 / p95 | Balanced hybrid Recall@10 / p95 | Semantic-first Recall@10 / p95 |
|---:|---:|---:|---:|
| 25,000 | 62.21% / 63 ms | 66.32% / 243 ms | 67.00% / 275 ms |
| 100,000 | 55.64% / 245 ms | 59.42% / 900 ms | 60.50% / 919 ms |
| 250,000 | 52.64% / 640 ms | 54.75% / 2,316 ms | 57.33% / 2,179 ms |

Semantic-first improves Recall@10 at each size in this corpus. It reaches the latency target at 25,000. At 25,000 the previous BGE semantic-first run had higher recall at 72.41% and p95 of 407 ms. Approximate vector indexing and cross-encoder reranking remain unmeasured. The full-scale target of 90% Recall@10 remains open. [Previous BGE results](PHASE5_RESULTS.md) · [Potion model card](https://huggingface.co/minishlab/potion-base-8M)

LongMemEval-S provides a second, personal-conversation workload. The first five non-abstention cases from each of six question types form a 30-question pilot with 8,958 passage windows. Each question's original history is scoped to a separate test agent and uses the question date as valid time. The result measures retrieval of distinct evidence sessions, with up to 80 candidate passages before grouping. Balanced hybrid reached **95.83% session Recall@10 and 32 ms p95**. Lexical reached 90.83% and 31 ms. Dense reached 90.83% and 21 ms. Balanced hybrid improved preference and multi-session recall in this pilot and had lower MRR than lexical (0.850 versus 0.894). Session retrieval accuracy and answer correctness are separate measures. [LongMemEval benchmark](https://github.com/xiaowu0162/LongMemEval)

Use the [BEIR archive instructions](PHASE4_RESULTS.md) and an isolated pgvector test server. The cleaned LongMemEval-S input SHA-256 was `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`. [Dataset download](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json)

```sh
HF_HUB_DISABLE_XET=1 TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1 \
  python scripts/beir-local-encoder.py --backend potion --max-tokens 192 --cache-dir /tmp/avraxe-models \
  encode /tmp/avraxe-beir 250000 /tmp/avraxe-potion.jsonl
HF_HUB_DISABLE_XET=1 TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1 \
  python scripts/beir-local-encoder.py --backend potion --max-tokens 192 --cache-dir /tmp/avraxe-models serve 18756
```

In another terminal with the disposable database URL set:

```sh
export AVRAXE_BEIR_EMBEDDING_URL=http://127.0.0.1:18756/v1/embeddings
export AVRAXE_BEIR_EMBEDDING_MODEL=minishlab/potion-base-8M
AVRAXE_BEIR_DIR=/tmp/avraxe-beir AVRAXE_BEIR_VECTOR_DIMENSIONS=256 AVRAXE_BEIR_QUERY_PREFIX='' \
  AVRAXE_BEIR_VECTORS=/tmp/avraxe-potion.jsonl AVRAXE_BEIR_PROFILES=lexical,balanced,semantic-first \
  node --experimental-strip-types scripts/benchmark-beir.ts
AVRAXE_LONGMEMEVAL_PATH=/tmp/longmemeval_s_cleaned.json \
  node --experimental-strip-types scripts/benchmark-longmemeval.ts
```

## Authorization and remaining work

- `workspace.shell.inspect` and `workspace.browser.inspect` accept an artifact grant and a previously verified artifact operation ID. The broker confines execution to the same tenant and agent workspace.
- `AVRAXE_BROWSER_PAGE_GRANTS` accepts `{tenantId, agentId, target, url, selector}` entries for exact public pages. `AVRAXE_GITHUB_SEARCH_AGENT_GRANTS` accepts `{tenantId, agentId, owner}` entries for approved public repository owners.
- Add `repair: {restore, reconcile}` to a health target to grant idempotent service recovery. Both control URLs share the acceptance endpoint's origin. The repair operation checks existing health before dispatch and uses the operation ID as the idempotency key.
- Owner-authorized schedules support creation and listing at `/api/agents/{id}/operation-schedules` and pausing at `/api/operation-schedules/{id}/pause`. A due occurrence and its task commit together. The scheduler verifies current authority, skips missed intervals, and avoids overlapping earlier unfinished occurrences.

Open work includes general desktop automation, native Hermes authentication and verification, unrestricted external tool coverage, proactive reasoning about owner preferences and commitments, open-ended hypothesis-driven planning, and broader large-corpus retrieval improvements.
