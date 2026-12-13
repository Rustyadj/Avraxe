# Phase 11 production audit

The starting deployment was `d7be9ae`, with two healthy loopback replicas,
the worker and broker online, and migration 016 applied. The deployment had no
existing tenant, agent, public Avraxe hostname, or configured Telnyx credentials.
Sentinel is a separate read-only upstream.

| Surface | Control |
|---|---|
| Agent provisioning | Tenant-wide administrative permission for runtime selection, configuration, and agent credentials |
| Workstation | Scoped owner access, independent working-directory probe, no-network default, exclusive streamed command lease |
| Git knowledge | Tenant-scoped projection, secret screening, digest check against current canonical content, commit receipt |
| CSP import | Schema and digest checks, content guard, external-claim ingestion, owner authorization |
| Telnyx | Raw Ed25519 signatures, replay window, provider event deduplication, recipient allowlist, recording disabled |
| Retrieval | Tenant, agent and temporal scope applied in both indexed and exact paths |

Open acceptance includes public HTTPS, configured provider access for live
Telnyx calls and SMS, real-time media, graphical/VM workstations, connector kernel
grants, bidirectional Git reconciliation, and full CSP store interoperability.
See [Phase 11 results](../PHASE11_RESULTS.md) for the release evidence.

## Deployment checks

The initial release was `a6539e50266cb6e064285da1bbb4fe49f09f02b4`.
Production remained on loopback. The local disk had 34 GiB free before activation.
The existing monitor and off-site backup timers were active. The two app replicas
were ready and PostgreSQL confirmed the populated upgrade through 018. The
owner credential is stored in a root-only file and the native launcher has a
separate agent-scoped token. The release did not change Sentinel.

The first deploy invocation exposed a stale configuration allowlist for scoped
workspace grants. The release accepted the explicit environment variable after
verifying the same grant through its ordinary deployment validation. The follow-up
takes its application key list from Compose and tests the .env configuration path.

The final deployed revision was `6c69a0c05e26789eefd9302bafe119c73e0ae552`.
Both production API replicas and the execution infrastructure were inspected
at that revision. The supervised native service uses an agent-bound systemd
credential, hides the Avraxe owner secret directory from the process, and
applies filesystem and resource restrictions. The supervisor completed a
verified objective after rollout. The terminal cancellation and lease
release were witnessed live. The final production backup restored the
populated post-release state. There were zero paired devices at inspection.
