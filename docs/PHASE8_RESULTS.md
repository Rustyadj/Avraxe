# Phase 8 agent command and memory evaluation

## Integration and production handoff

PR #13 merged at `27a8b32454c6036cfa987e8ddf2beb4f94cd0a8f` after all six CI jobs, 70 local regressions, clean dependency audits, the populated migration tests, and the published-broker acceptance. This branch uses that merge as its base. The new 012 migration adds objective records, plan-to-task bridges, leases, proof references, and event history. The upgrade test starts from populated migration 011, preserves existing verified operation evidence and schedules, and creates a new objective afterward.

Production was observed at image `avraxe-os:37e39f1` during the review. The rollout of PR #13 was handed to infrastructure in the existing PR. [Deployment handoff](https://github.com/Rustyadj/Avraxe/pull/13#issuecomment-7473357354)

## Command and planning

A tenant owner creates an objective with a planning identity, allowed capabilities, an eligible execution pool, and an independent acceptance operation. The worker monitors deadlines, expires lost planning leases, chooses execution agents using their grants and recent performance, schedules dependency-ordered steps through the existing kernel, and advances or reopens the objective after actual outcomes. A replan can reuse an already verified identical step. Its final acceptance operation is a fresh independent check. PostgreSQL ties verified objective state to evidence from that final task.

The owner may opt into the existing pure model runtime as planner with `plannerMode: "model"`. The worker retrieves bounded agent-specific historical context and validates the proposed graph with the same authorization and execution gates as an external planner. External planners use the bound MCP interface. The **optional native launcher** polls the inbox and persists a claim before starting Codex or Claude Code. Both native planners use the existing agent-bound MCP gateway with a restricted planning tool set.

- `POST /api/agents/{plannerId}/objectives` creates an owner-authorized objective. Supply `goal`, `idempotencyKey`, `allowedCapabilities`, and `acceptance` with its capability, objective and parameters. Optional fields include `executorIds`, `acceptanceAgentId`, `deadline` and `plannerMode`.
- `GET /api/objectives` lists pending objectives. `GET /api/objectives/{id}` exposes progress, statuses and verifier metadata. Agent-bound readers see only their own objectives.
- MCP tools claim, report progress and submit plans. Each dependency refers to an earlier step key. Executors and scheduling are decided by the kernel. Agent-bound planners see the acceptance purpose and capability. The owner retains the acceptance parameters.
- Caps are six planning claims, three plan revisions, and twelve steps per revision. The broker operation limits and evidence rules still apply to each execution step. Authorization and security failures halt alternate plan dispatch. Deadline alerts are durable, and an expired deadline closes further planning. Previously dispatched steps keep their operation lifecycle.

```sh
node --experimental-strip-types src/cli.ts operator-agent --provider codex
node --experimental-strip-types src/cli.ts operator-agent --provider claude --once
```

Configure `AVRAXE_API_URL` and a valid `AVRAXE_AGENT_TOKEN` for the same planner identity on an authorized host with the chosen authenticated client. The polling launcher is optional and uses the existing task service. It launches planning only after obtaining the short-lived lease. It reports process telemetry separately from the kernel's completion state.

### Live native handoff

Against a disposable database and loopback API, Codex claimed an objective and submitted the intentionally unavailable archive probe. The kernel tried the authorized recovery routes, recorded `MEMORY_NOT_FOUND`, and requested replanning. The launcher started Claude Code under the **same Avraxe identity**. Claude Code retrieved the historical marker through MCP and submitted a new plan. Avraxe delegated a capture to a different executor, verified the result through a fresh authoritative read, and promoted that verified procedure to memory. The completed objective had two plan revisions and two progress notes.

Codex took 27.19 seconds with 162,074 input tokens including 144,128 cached, and 391 output tokens. Dollar cost was unavailable. Claude Code took 18.39 seconds and reported a nominal usage cost of USD 0.09014. The launcher observed the intermediate `VERIFYING` stage. The final evidence, authorized readback and procedure promotion were verified separately in the evaluator.

```sh
node --experimental-strip-types scripts/evaluate-native-mcp.ts --objective-handoff codex claude
```

Set `AVRAXE_TEST_DATABASE_URL` to a disposable pgvector server and use authorized, already authenticated clients. The evaluation launches real clients and can consume model quota. A separate regression exercises an expired lease and a changed persisted model setting. Managed planning was tested with a deterministic provider fixture. Hermes, desktop automation, native delegated coding with independent semantic verification, and using the promoted procedure in a subsequent live objective remain open.

## Memory results

The expanded LongMemEval-S benchmark ran all **470 answerable cases**, using 140,640 passage windows scoped to separate histories. It applies the question date as valid time and scores evidence-session retrieval, with the first ten distinct sessions from up to 80 ranked passages.

| Profile | Session Recall@10 | MRR | p95 |
|---|---:|---:|---:|
| Lexical | 89.26% | 0.851 | 80.18 ms |
| Balanced hybrid | 90.87% | 0.864 | 72.75 ms |
| Dense | 90.02% | 0.812 | 23.36 ms |

Balanced recall was **71.63% on temporal questions**, 96.80% on multi-session questions, 98.61% on knowledge updates, and 93.33% on preference questions. These scores measure evidence retrieval. The dataset does not independently score operational procedures, contradictions, authorized cross-agent sharing, or answer generation. [LongMemEval](https://github.com/xiaowu0162/LongMemEval)

The matched SciFact rerun used the same 25,000 documents, BGE vectors, provider process, four-way concurrency, and all 300 held-out queries at the Phase 5 and Phase 6 PR revisions. Recall and MRR matched for every retrieval profile. Semantic-first measured **72.41% Recall@10** in both revisions, with p95 **478.21 ms** and **521.50 ms**, respectively. The previous 25,000-memory quality drop compared BGE with Potion. The matched results remove the apparent quality regression at that size and configuration. Timing varied between sequential runs on the shared host. [Phase 5 evaluation](PHASE5_RESULTS.md) · [Phase 6 evaluation](PHASE6_RESULTS.md)

Reproduce the full LongMemEval run with the same cleaned dataset and Potion endpoint listed in [Phase 6 results](PHASE6_RESULTS.md).

```sh
AVRAXE_LONGMEMEVAL_PER_TYPE=0 AVRAXE_LONGMEMEVAL_PATH=/tmp/longmemeval_s_cleaned.json \
  AVRAXE_BEIR_EMBEDDING_URL=http://127.0.0.1:18756/v1/embeddings \
  node --experimental-strip-types scripts/benchmark-longmemeval.ts
```
