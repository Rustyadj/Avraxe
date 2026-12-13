# Avraxe Phase 9 audit

_2026-12-13. Auditor: Claude Code, branch `claude/phase9-cognitive-engine`._

## Recovered state

| Item | Observed |
|---|---|
| `origin/main` at start | `6c6213d` (#20 gVisor procedure) |
| `origin/main` during work | `ebc371b`: Codex merged #21 "active recovery", which uses migration **015** |
| Production `/opt/avraxe` | Loopback only (127.0.0.1:3100/3101). Image `avraxe-os:6c6213d` at start, `avraxe-os:ebc371b` by end of session. `/healthz` 200 |
| Public exposure | None. The owner rule still holds: no public route until domain, DNS, HTTPS and auth are verified |
| Host | 4 vCPU, 15 GB RAM, disk 81–83%. Shared with Sentinel, Hermes agents and Codex evaluations |
| PR #16 (Codex, draft) | Hermes planning, migration 013. Still draft and conflicting. Not modified. Its migration only changes the `agent_objectives.planner_mode` check, so the version-keyed runner can apply it in any order |
| Codex local branches | `codex/active-recovery` (became #21) and `codex/phase10-live-intelligence` (unpushed; rebased copies of this branch's first two commits with the migration renumbered to 016). Neither was modified |
| Open PRs | #16 (draft) and Dependabot #6–#12 and #17. None were touched |
| Baseline tests | 82/82 at `6c6213d`. Main reports 88 at `ebc371b` |

## Coordination decisions

- Migration numbers: 013 is reserved for Hermes (#16), 014 is devices, 015 is active recovery (#21), and 016 is cognitive memory (this branch). The cognitive migration was renumbered after #21 merged. It had not been applied to any persistent database.
- This branch rebased onto `ebc371b`. Two conflicts were resolved by keeping both sides:
  - `src/execution/worker.ts`: imports.
  - `test/operator-mcp.test.ts`: the tool list now includes #21's `avraxe_report_objective_failure` and this branch's memory tools.
- For the Phase 8 upgrade fixture, main's equivalent change was kept.
- No work was split with Codex. The Hermes planning protocol stays in #16.

## Findings fixed in this phase

| Finding | Fix |
|---|---|
| The approximate (HNSW) path failed with `42P18` ("could not determine data type of parameter $8"). It was never exercised by tests | Parameters bound. A regression test compares approximate and exact results and scoping |
| An MCP test left a client open, so the server never closed and the test hung | The test now closes the client it opened |
| Upgrade fixtures populated pre-upgrade state through current code, which reads tables from later migrations | Pre-upgrade rows are now written as the earlier release wrote them |
| Imperative text from tools or web pages could be stored as if it were guidance | Only owner-originated imperatives become `instruction`. A CHECK constraint enforces it |
| Verified facts could be asserted without evidence | A `verified_fact` requires a verified operation (CHECK constraint, enforced on ingestion) |
| No token accounting | Provider-reported usage is recorded on tasks |

## Environmental hazard observed

The transactional outbox reads below the cluster-wide `pg_snapshot_xmin`. While a long benchmark load ran on the same PostgreSQL server, events committed by a concurrent test stayed invisible until the load transaction finished. The same failure reproduced at `origin/main` (`6c6213d`), so it is not a regression. Consequence for production: a long-running transaction anywhere in the cluster delays event delivery, including awareness updates and cognitive ingestion. Keep analytical or bulk work off the production cluster, or bound transaction duration (`idle_in_transaction_session_timeout`, statement timeouts).

## Security boundaries respected

- No firewall, DNS, TLS or public-route changes.
- No deployment over Sentinel.
- No production data copied into tests.
- No changes to the `avraxe-pin-*` or `avraxe-codex-*` containers, or to Codex's worktrees.
- Benchmarks used public datasets (BEIR, LongMemEval-S cleaned) and a disposable PostgreSQL container on loopback.
- External research was verified against primary sources. The Craft Sharing Protocol was checked against its GitHub specification (v0.19.0, Apache-2.0), not press coverage.
