# Platform continuation

The continuation starts from `721f91b`. Phase 11 production was running
`6c69a0c`. The two loopback readiness endpoints returned 200, the native
Codex launcher was enabled and active, and the Avraxe Operator workstation
completed consecutive commands and released the lease after cancellation.
The Orchid, Cedar, and Maple objectives each retained independent proof.
The recovery API reported two successful strategy reuses. All six Sentinel
container IDs matched the saved Phase 11 baseline.

The retained Hermes and Claude Code traces each show two verified disposable
objectives with three attempts on the first round and one after restart.
The archived regression suite passed 105 tests. PRs #25 and #26 were merged,
each with eight passing checks. The archived synthetic benchmark returned all
64 expected results at each corpus size with zero foreign results and a p95
of 120.3 ms at 250,000 memories. Claude Code's retrieval checkout was left
in place.

## Public ingress

Keep the two replica ports on loopback. Set `AVRAXE_DOMAIN` for the existing
Traefik deployment command once the Avraxe hostname is assigned and its DNS
is published. For direct DNS, set `AVRAXE_EXPECTED_DNS_IPS` to the space-separated
public addresses in the rollout environment. The deploy script checks the
complete A and AAAA address set before changing the stack. After activation,
`bash scripts/check-public-https.sh HOSTNAME IP [IP ...]` validates normal
certificate verification and application readiness for every published
address. Run this check from outside the VPS for an independent public result.
For a managed proxy, use its published addresses in the check.

## Hermes provider credentials

Configure `AVRAXE_HERMES_AGENT_GRANTS` with the tenant UUID, agent UUID,
provider, and exact model. Put the dedicated provider credential at
`secrets/tools/TENANT_UUID/AGENT_UUID/PROVIDER_ENV_NAME`, with the directories
traversable by the broker UID and the credential owned by the broker UID
with mode 0400. The broker uses the scope of the model session for the lookup.
A tenant-wide credential file with the same name cannot satisfy this lookup.
The tenant's sandbox policy must enable the agents profile and egress to
the selected provider hosts. Existing Hermes installations using a top-level
tool secret must move a dedicated credential into the scoped path before
upgrading. Removing the file prevents further secret injection.

## Device grants

Owners can read and replace a grant at
`/api/devices/DEVICE_UUID/agents/AGENT_UUID/grants` with an exact `actions`
list. This release delegates `system.info` and `screen.capture`. The device
must also allow the action. Agent-bound operator tokens can submit these
commands through the existing commands endpoint and read their own command
receipts. The connector still enforces its local controls. Withdraw the
grant with an empty list. Withdrawal cancels affected queued commands. Delivery
rechecks the grant, agent status, and principal credential.

## Git and Craft exchange

Use the existing `sync-knowledge.ts export` and `record` commands for the
generated `AGENTS.md`. For Git to Avraxe, commit reviewed Markdown of up to
4,000 bytes at `.avraxe/knowledge.md`, then run
`sync-knowledge.ts import AGENT_UUID PROJECT COMMIT` with the same owner
credential and API origin used for export. The import is an external
observation scoped to the project. Each commit has an idempotent ingestion
receipt, and the owner can check its state under the agent's
`/knowledge/imports` endpoint. Git transport and branch review use the
checkout's existing remote configuration.

The optional `scripts/sync-craft.py` uses the upstream CSP 0.19.0 SDK and file
backend at commit `2954bbfbefb071050fd2cc52130a6b055a7e7df5`. With these
packages installed in an isolated Python environment, pipe an Avraxe Craft
export into `sync-craft.py --root ROOT publish STORE_URI --actor ACTOR`.
The store must already exist. The script verifies the revision locally and
reads it back from the store after publication. Updating an existing Craft
requires the reviewed index digest via `--expected-index`.
`sync-craft.py --root ROOT import-document PINNED_CRAFT_URI` verifies the
stored revision, including its assets and known lifecycle state, and outputs
the body as an Avraxe memory import document. Submit that JSON to the
agent's ordinary memory import endpoint. Imported bodies enter the existing
external observation pipeline. Assets stay in CSP and are never executed.

## Production prerequisites

- The host has Traefik with a file provider, but Avraxe has no assigned
  public hostname, authorized DNS record access, or installed route.
- Telnyx's read-only inventory endpoint returned HTTP 401 for the host's
  existing credential. The production Avraxe Telnyx credential file is
  empty. Live calls and messaging require an authorized replacement
  credential, assigned numbers, webhook verification, and public ingress.
- A dedicated Hermes provider credential is required before activating a
  production grant. Reusing the native Codex launcher's OAuth session
  would couple their credential refresh and revocation.
- The VPS has four CPUs, approximately 10 GiB available memory and 35 GiB
  free disk. The guest has neither a `/dev/kvm` device nor CPU virtualization
  flags. No VM image has been approved for production.

## Graphical workstations

Select **Browser and desktop** under **Workstations**, verify the workspace,
and select **Open desktop**. The browser sandbox runs an X11 desktop and
terminal on the same persistent per-agent disk used by the shell console.
The tenant must have the `browser` profile in its sandbox policy. The
workstation runs with network denied. The browser sends frames and owner
input through the authenticated Avraxe API over the usual private tunnel
or HTTPS route. The X11 display stays inside the sandbox.

The container session can expire and be rebuilt. Workspace files survive
the rebuild. Window and process state are tied to the live session. The broker
distinguishes graphical sessions from short-lived terminal sessions. Input
references the session shown in the viewer, and changing agents or closing
the viewer clears the frame.
