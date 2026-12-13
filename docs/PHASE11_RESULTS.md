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
