# Phase 10 audit

## Baseline

GitHub reported PR #21 merged at `ebc371b382945afa6082fc83a909ede5da4daf5a` with eight successful checks. Both production API readiness probes returned ready. The worker, API replicas, broker and egress service ran the same image. PostgreSQL recorded migration 015. The previous local logs recorded 88 tests and verified Codex-to-Claude handoff. There were no later main commits at intake.

Draft #16 supplied the opt-in Hermes planner. Two committed Phase 9 changes supplied the cognitive memory engine and its MCP gateway. They were integrated by cherry-pick, preserving attribution. Uncommitted Phase 9 retrieval work remained in its original worktree. Cognitive memory moved to migration 016. The reserved Hermes migration remains 013 and the migration runner applies it additively regardless of installation order.

## Findings

- Recovery and cognition both require privileged state transitions to remain fenced. Scheduled cognitive runs now check the live lease under a row lock, omit already-running jobs, and bound owner-triggered backlog processing. Manual runs target the requested agent and kind.
- An organization-visible summary can point to privately scoped sources. Evidence expansion and provenance now enforce visibility at every ancestry hop. Bound agents cannot retrieve a different agent's private execution or ingestion metadata by following provenance edges.
- Credentials remain external to Git and PostgreSQL memory. The Hermes planner requires an explicit scoped broker grant and provider selection. The OAuth acceptance uses the installed client's unexpired login in disposable storage, then drops it. Production Hermes authentication is separate from the isolated acceptance.
- Provider declines, credential failures and authorization holds remain distinct. A bounded format recovery can parse one fenced JSON object. Plans still go through executor grants, capability contracts and independent acceptance.
- ACP can expose tools configured by the client. The Phase 10 planner uses a model-only runner, while ACP and native MCP process checks use a sandbox workspace. Workspace restart and protocol checks are separate from granting privileged native tools.
- No production or Sentinel credentials were copied into the repository or test databases. Avraxe's separate release and migration pipeline remains responsible for deployment.

See [Phase 10 results](../PHASE10_RESULTS.md) for measured runtime and routing results.
