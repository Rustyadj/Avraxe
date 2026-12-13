# Phase 10 results

## Cross-session learning

Two independently constructed archive objectives were submitted per authenticated native runtime. Each used a different historical marker and a throwaway runtime process. Between objectives the worker stopped and restarted. The first objective traversed two controlled failures before the authorized route succeeded. A fresh database read verified the artifact and independent acceptance verified the objective. The successful recovery was available as a procedural memory before the second objective. Both second plans cited the learned route.

| Runtime | Verified completion | Attempts | Recurring route failures | Elapsed | Provider-reported cost |
|---|---:|---:|---:|---:|---:|
| Codex | 2/2 | 3 → 1 | 2 → 0 | 44.89 s → 39.34 s | Unreported |
| Claude Code | 2/2 | 3 → 1 | 2 → 0 | 31.35 s → 43.44 s | USD 0.17442 → 0.19678 |
| Hermes (brokered) | 2/2 | 3 → 1 | 2 → 0 | 20.35 s → 20.18 s | Unreported |

Codex reported 186,895 → 155,636 input tokens and 964 → 739 output tokens. Claude Code reported 16 → 14 uncached input tokens and 2,089 → 3,441 output tokens, alongside separate cache counters. Hermes reported 1,195 → 1,669 input tokens and 173 → 184 output tokens. Each runtime retrieved the exact marker for both independently verified outcomes. This small live evaluation establishes persistence and changed execution behavior on the fixture. Claude Code latency and cost increased on the second turn. Hermes input and output token counts also rose.

Run each authenticated native client with `node --experimental-strip-types scripts/evaluate-native-mcp.ts --cross-session codex` or `--cross-session claude` and a disposable pgvector database. Run the Hermes pair with `scripts/evaluate-hermes.ts`, `AVRAXE_EVAL_CODEX_AUTH_FILE` and `AVRAXE_EVAL_HERMES_MODEL` against a disposable broker project. All three runs exhausted the planned recoverable failures under their scope and recorded zero unnecessary terminal refusals in this fixture. Production has no agent traffic from which to derive a refusal rate.

## Hermes

Hermes 0.19.0 produced a credentialed model response matching the independently checked acceptance marker, using the explicitly selected `openai-codex` provider and `gpt-6.2-sol` request. The isolated broker started native ACP and MCP processes and recovered both after replacing the sandbox. MCP returned 10 tool definitions on both sides of that replacement. The managed objective uses the same capability catalog, historical memory and independent verifier as the existing planner.

The installed runtime was checked against the [Hermes ACP documentation](https://github.com/nousresearch/hermes-agent/blob/v0.21.6/website/docs/user-guide/features/acp.md) and the [ACP session setup specification](https://agentclientprotocol.com/protocol/v1/session-setup). The installed 0.19.0 runtime is older than the nearest indexed Hermes documentation. No protocol-compliance claim extends beyond the exercised operations.

## Jev

The prior read-only Sentinel evaluation of hosted `jev-1.13.0` reported 51/55 raw route matches, 39/55 overall correct routing verdicts, p50 97 ms, p95 198 ms, and zero unsafe fast paths after policy. It took none of the eligible tool fast paths and did not measure cost savings. The current public API and model IDs were checked. [TypeSafe model documentation](https://docs.typesafe.ai/models)

Fresh inert baselines on the same 55 labeled cases returned 43/55 route matches with one unsafe suggestion for deterministic keyword rules, 29/55 with eleven unsafe suggestions for leave-one-out text classification, and 30/55 with zero unsafe suggestions for always using the assigned runtime. Their measured p95 prediction times were 0.100 ms, 2.928 ms and 0.00031 ms respectively. The new baseline evaluation performs no dispatch. Raw route accuracy and policy verdict are distinct measurements. No current Avraxe-scoped Jev credential or paired live generative-classifier benchmark was available. No adoption decision for agent selection, task priority, memory scoring or capability routing is justified by this sample. Avraxe keeps authority, routing and model selection in the existing kernel.

An authenticated brokered Hermes objective reached `VERIFIED_COMPLETE` with independent evidence after handling local CLI startup notices separately from the model response. The controlled objective took 10.66 s, and the runtime recorded 1,177 input and 211 output tokens. The provider did not separately report the served model or actual cost. The reported estimate was zero, which is kept separate from actual cost. Production still requires an explicit Avraxe Hermes credential and per-agent broker grant.

## Retrieval and release checks

The 36-query, 184-memory concept fixture was run sequentially against the PR #21 tree and the integrated Phase 10 working tree. Recall@10 held at 50.0% lexical and 83.33% synthetic hybrid. Lexical p95 rose from 6.64 to 8.62 ms and hybrid p95 rose from 7.06 to 12.35 ms. These local runs share the host with other processes. They do not establish production latency or a retrieval-quality improvement.

The disposable PostgreSQL regression suite passed 102 tests, including agent isolation, original proof linkage, populated-schema upgrades, recovery, and desktop connector checks. TypeScript, the production dependency audit, and whitespace checks passed. The release PR records the final CI and merged revision.
