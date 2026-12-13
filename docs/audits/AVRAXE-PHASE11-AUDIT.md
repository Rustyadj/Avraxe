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
