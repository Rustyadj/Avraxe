# Phase 11 platform activation

The starting production revision was `d7be9ae5fd94a1143e3f44a4e08280087499a062`.
Both application replicas, the worker, the sandbox broker and egress proxy were
healthy. PostgreSQL had migrations through 016 and no tenants or agents. GitHub
showed PR #22 merged with eight successful checks.

## Implementation

- The console uses the authenticated API for onboarding, agent settings, objectives
  and independent verification, queued work, streamed workstation commands,
  connector status, temporal memory, learning history, procedures, Git knowledge,
  communications, audit, and system health.
- Native Codex and Claude agent assignments use the explicitly configured model.
  Owner or operator credentials remain scoped by tenant and agent. The existing
  recovery classifiers and provider restrictions remain in effect.
- The workstation layer provisions and probes a persistent broker workspace.
  Terminal streams run under owner authority with a per-workstation lease; client
  disconnect aborts the command. The initial provider is the existing container
  broker with network denied.
- The Git helper exports the canonical `AGENTS.md` projection and records its
  matching Git commit and digest. Git remains a projection of PostgreSQL.
- The CSP 0.19.0 adapter validates the document and revision digests for asset-free
  procedure bundles and assigns imports external-claim provenance. [CSP specification](https://github.com/craftsharingprotocol/craftsharingprotocol/tree/2954bbfbefb071050fd2cc52130a6b055a7e7df5)
- The Telnyx inbox verifies raw webhook signatures and timestamps before ingesting
  deduplicated events. Outbound SMS requires an assigned number, owner confirmation,
  and a configured destination allowlist.

## Retrieval

The synthetic benchmark uses 64 historical lookups per corpus and includes
cross-tenant vector copies. The baseline approximate query returned zero expected
top results in these slices. A scoped exact fallback runs when no approximate
candidate meets the requested slice and distance threshold. These measurements
cover retrieval, not generated answer correctness.

| Corpus | Expected top result | Foreign results | p50 | p95 |
|---:|---:|---:|---:|---:|
| 25,000 | 64/64 | 0 | 21.9 ms | 29.0 ms |
| 100,000 | 64/64 | 0 | 43.5 ms | 53.8 ms |
| 250,000 | 64/64 | 0 | 88.1 ms | 120.3 ms |

Reproduce on disposable PostgreSQL with `node --experimental-strip-types scripts/evaluate-platform-scale.ts` and a `DATABASE_URL`. The corpus uses synthetic 16-dimensional vectors. Higher-dimensional provider embeddings and heterogeneous production data require separate measurement.

## Initial release verification

[PR #24](https://github.com/Rustyadj/Avraxe/pull/24) merged at
`a6539e50266cb6e064285da1bbb4fe49f09f02b4`. The local suite passed 105 tests.
The push and pull request workflows passed all eight jobs, including the full
stack deploy/rollback, restore, sandbox isolation, and image security checks.
Playwright verified the owner console against a disposable PostgreSQL-backed app
by creating a Codex agent, reading its configured model, and navigating to the
temporal graph and health panels.

Production applied 017 and 018 after creating a pre-deploy backup. Both loopback
replicas reported ready on the expected release. The worker, PostgreSQL, broker,
and egress proxy were confirmed running. Sentinel's container identities were
unchanged. The scheduled backup restored into a scratch database. Rollback was
exercised on CI.

The owner can open the production console through a port forward to
`127.0.0.1:3100`. A host administrator can transfer the credential from
`/opt/avraxe/secrets/owner-bootstrap.json` through a private channel. Use **Agents**
to create the identity and **Settings** to choose its exact runtime/model and
issue an agent-scoped credential. **Workstations** provisions and verifies the
shell profile. For an authorized native runtime, run
`AVRAXE_AGENT_TOKEN_FILE=/path/to/agent-token AVRAXE_API_URL=http://127.0.0.1:3100 node --experimental-strip-types src/cli.ts operator-agent --provider codex`
under the account with the approved native provider session. The token file
may be the credential JSON or the raw token. The agent launcher processes the
external objective inbox.

`Avraxe Operator` is provisioned in production with an agent-bound operator
credential and Codex model setting `gpt-6.2-sol`. Its owner terminal wrote a
witness and read it from a separate broker session. A rapid consecutive request
exposed a lease release race. The follow-up holds the response open until the
workspace session and database lease are released, and the regression exercises
back-to-back streams.

### Live acceptance evidence

The Orchid objective `c98b45fd-7cf3-486c-a82d-9e820f9b6b98` reached
`VERIFIED_COMPLETE`. Authenticated Codex retrieved historical memory and submitted
a dependency-ordered plan over MCP. The execution kernel researched three
alternatives. The existing-file read returned `BROKER_HTTP_404`, after which the
active workspace write succeeded. Broker file digest proof is
`a60f8e61-764f-465f-b742-f95707ca8a8c`. The final acceptance independently read
the captured memory. The production browser displayed the evidence and streamed
the workspace witness successfully.

The worker materialized the verified recovery in procedural memory, then
restarted before the next evaluation. The Git projection of the production
agent was committed to a private local Git repository as
`2695234918e85bc73bd8a1d223192803551862c9`. Avraxe read back the canonical receipt
for that commit under `production-acceptance`.

A fresh production backup restored with 18 migrations, one tenant, nine memory
versions, and five queued or completed tasks. The drill used an independent
scratch database and left production data in place.

The independent Cedar objective `60924435-8692-4230-b44b-84840b703fc9` also reached
`VERIFIED_COMPLETE`. In its submitted rationale, the new Codex process cited the
original Orchid task and its verification. The kernel selected the learned
`write-active-workspace` strategy first and produced broker proof
`f95eba7c-5200-4b6c-a4c3-735b90415867`. The final availability check used durable
memory evidence `db05782f-2067-43e0-9351-d05cfda2dfd9`.

| Production acceptance | Orchid | Cedar, after restart |
|---|---:|---:|
| Artifact execution attempts | 2 | 1 |
| Controlled failures | 1 | 0 |
| Exact historical marker retrieved and verified | Yes | Yes |
| Codex launcher latency | 36.386 s | 35.838 s |
| Provider-reported input tokens | 226,906 | 218,012 |
| Provider-reported cached input tokens | 196,864 | 199,808 |
| Provider-reported output tokens | 1,191 | 1,156 |

The provider did not report cost. The production recovery API recorded six
completed operations, one recovery case, one successful recovery, one verified
strategy reuse, zero repeated failures, and two independently completed
objectives. The one case took 65.57 ms from the failed approach to terminal
operation state. These are controlled acceptance results. They do not estimate
the unnecessary refusal rate for general production work.

## Open production work

Public HTTPS requires an owner-selected Avraxe hostname and DNS. No public
route was installed. Live voice and SMS require a provisioned Telnyx account,
configured number and webhook, and a media/consent implementation for calls.
Production acceptance used Codex. The production tenant still needs an Avraxe
Hermes provider grant. Hermes and Claude Code also passed fresh authenticated
evaluations in isolated services. Broader coding, research, planning, and workstation
learning trials remain open, as do graphical workstations, human takeover,
VM isolation, desktop connector capability grants, full Git synchronization,
and full CSP interoperability. Jev remains outside routing.

## Final deployment verification

[PR #25](https://github.com/Rustyadj/Avraxe/pull/25) deployed as
`6c69a0c05e26789eefd9302bafe119c73e0ae552`. All eight push and pull request checks
passed, as did the 105-test local regression suite. Both API replicas served
readiness responses at the expected revision. The worker, PostgreSQL, broker
and egress proxy were verified. Back-to-back terminal commands finished in
separate sessions, and a live cancellation released the lease.

The host enables `avraxe-native-operator.service` for the single production
Codex agent. Its systemd credential is the agent-bound token. The service uses
the existing authenticated native account and cannot read the Avraxe owner
credential directory. It needs the production dependencies from the lockfile
installed on the host because the native process runs outside Compose. A
missing host dependency stopped the first service invocation. Installing the
locked production dependencies and restarting the service resolved it.

After rollout, the supervised launcher independently completed Maple
`8ccaeb83-908b-4bf1-8c15-3c368775eb52` in one artifact attempt using the
learned approach. Artifact proof is `c6385f9a-e123-4e99-81c3-05569440613d`.
The final production metrics recorded three completed objectives, nine
operations, one successful recovery, two verified strategy reuses, and zero
repeat failures or unnecessary refusals in this workload. The final production
backup restored 18 migrations, one tenant, 19 memory versions, and nine tasks
into an independent scratch database. The Git projection resides in the
host's protected Avraxe data directory.

### Authenticated acceptance in disposable services

Both Hermes and Claude Code completed two separately constructed, independently
verified objectives against the released kernel. Each restarted between
objectives, learned the stable archive strategy, and reduced attempts from
three to one and recurring route failures from two to zero.

| Runtime | Verified objectives | Attempts | Elapsed | Output tokens | Provider-reported cost |
|---|---:|---:|---:|---:|---:|
| Hermes | 2/2 | 3 → 1 | 21.819 → 21.752 s | 181 → 222 | Unavailable |
| Claude Code | 2/2 | 3 → 1 | 34.392 → 33.747 s | 1,844 → 2,405 | $0.1644 → $0.1906 |

Hermes recorded 1,202 and 1,665 input tokens on the paired objectives. It
requested `gpt-6.2-sol` through the configured Codex provider. The provider did
not attest the served model or report actual cost. The broker recovered all
ten MCP tools and retained the workspace after replacing the Hermes sandbox.
Claude Code reported 16 and 14 uncached input tokens, 13,989 and 15,665
cache-creation input tokens, and 77,790 and 85,437 cache-read input tokens.
Fewer execution attempts did not imply lower token usage or cost in these runs.
