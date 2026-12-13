# Avraxe OS development ledger

The persistent record of what is done, what is deployed, how it was verified, and what is
genuinely blocked. Update it with every release. Newest entries first.

## Production

| | |
|---|---|
| Host | Hostinger VPS, 4 vCPU (no `/dev/kvm`), 15 GiB RAM (~10 GiB available), 193 GB disk at 84% |
| Stack | Compose project `avraxe` in `/opt/avraxe`, loopback 127.0.0.1:3100/3101, deployed by `scripts/deploy.sh` (verified backup → migrate → rolling replace → automatic rollback) |
| Release | see the latest entry below; `.deploy/` in `/opt/avraxe` records the current and previous tags |
| Native operator | systemd `avraxe-native-operator` (host node, `operator-agent --provider codex`), restarted after each release |
| Neighbours | Sentinel and Hermes containers are a separate project and are never touched |

## Capability audit (requirements → state)

| Capability | State | Evidence / blocker |
|---|---|---|
| Container workstations, terminal, GUI desktop | Live | #29; `src/workstations`, browser profile X11 desktop |
| VM workstations | **Blocked (hardware)** | `WorkstationProvider` interface exists; the guest has no `/dev/kvm` or virtualization flags. Needs a KVM-capable host or nested virtualization from the provider |
| Device grants | Live | migration 020, `src/devices` |
| Bidirectional Git sync, CSP | Live | `scripts/sync-knowledge.ts`, `scripts/sync-craft.py` (docs/PLATFORM_CONTINUATION.md) |
| Hermes providers | Code live; **activation blocked (credential)** | needs a dedicated Hermes provider credential (reusing the Codex OAuth session would couple revocation) |
| Native operator | Live | systemd unit, restarted on each release |
| Telnyx SMS / call webhooks, per-agent numbers | Code live; **blocked (credential + ingress)** | one number per agent enforced in `AVRAXE_TELNYX_ROUTES`; Telnyx returned 401 for the host credential, the prod key file is empty, and webhooks need public HTTPS |
| Real-time voice | **Not built; blocked upstream** | depends on Telnyx media streaming with a working credential and public WSS ingress. Agents' voice preference is stored; no streaming pipeline exists yet |
| Consistent identity | Live | per-agent principals and bound tokens; events are attributed to principals |
| Public HTTPS | **Blocked (DNS authority)** | Traefik route template and `AVRAXE_DOMAIN` deploy path exist; no hostname or DNS record has been assigned. The owner rule is to stay loopback until domain, DNS, TLS and auth are verified |
| Checkpoints, interrupted-session recovery | Live | lease recovery and parking of at-most-once runtimes (`src/execution/tasks.ts`); verified objective steps are reused across plan revisions |
| Agent-to-agent delegation | Live | objectives: a planner agent assigns steps to executor agents with an independent acceptance agent |
| Temporal knowledge graph | Live | bitemporal memory, knowledge projection and revisions |
| Cognitive memory, procedure reuse | Live | `src/cognition`, learned recovery strategies (`learnedStrategy`) |
| Owner dashboard | Live | `public/` served by the API |
| Agent model configuration and routing | **Live in #31** | per-agent model plus ≤3 fallbacks, named providers, catalog discovery, owner pricing |
| Versioned embeddings, migration, rollback | **Live in #31** | migration 021, `avraxe embeddings status/activate/rollback` |
| CPU embedding server | **Live (d1a6e2f)** | `AVRAXE_EMBEDDINGS=1` (TEI CPU, BGE-small), `AVRAXE_RETRIEVAL_PROFILE=semantic-first`, `AVRAXE_VECTOR_MAX_DISTANCE=0.8`; results in `docs/results/embeddings/README.md` |
| Red-team agent | **Live in #31** | authorized engagements, scoped Kali workstation (docs/SECURITY_ASSESSMENTS.md). Kali image built on request (`AVRAXE_SANDBOX_KALI=1`); HTTP(S) only by design |
| Execution resilience | Live (+ model fallback in #31) | failure taxonomy (`src/recovery/policy.ts`), alternative approaches per capability, decomposition into dependent steps, strategy reuse, partial vs blocked outcomes, unnecessary-abandonment detection, resume on authorization restore (#30), metrics (`src/recovery/metrics.ts`). Model fallback is recorded in task output, `task.model_fallback` events and `recoveryMetrics.tasksServedByFallbackModel` |

## External blockers: exactly what is needed

1. **Public hostname**: a DNS A/AAAA record for the chosen Avraxe hostname pointing at the
   VPS, then `AVRAXE_DOMAIN=<host> scripts/deploy.sh`. This unblocks webhooks and remote voice.
2. **Telnyx**: a valid API key (the current one returns 401), the numbers to assign per agent,
   and the webhook public key. Write the key to `/opt/avraxe/secrets/telnyx_key`, and set
   `AVRAXE_TELNYX_ROUTES` and `AVRAXE_TELNYX_PUBLIC_KEY`. Requires 1.
3. **Hermes**: a dedicated provider credential for the Hermes grant.
4. **Model API keys** (only those the owner wants): GLM / DeepSeek / Qwen / OpenAI / Anthropic.
   Put each in `/opt/avraxe/secrets/providers/<id>` and list it in
   `config/model-providers.json` with `keyFile`. Pricing is entered by the owner; nothing is
   hardcoded.
5. **VM workstations**: a KVM-capable host (bare metal or a plan with nested virtualization).
6. **Raw-socket security scanning** (optional): host firewall changes for per-session network
   namespaces. This is an owner decision because the host is shared.

## Entries

### 2026-12-13 10:58 UTC: production audit after d1a6e2f (Claude)

- **Release**: d1a6e2f, previous 245ad4d. Migrations 001–022 applied; the pre-deploy backup was
  taken at 10:56. Both release images and every sandbox profile image are pinned
  (`avraxe-pin-*`), including Kali.
- **Health**:
  - `/readyz` returns 200 on 3100 and 3101.
  - The monitor reports `state: ok` for all services, including `embeddings`.
  - `avraxe-monitor.timer`, `avraxe-offsite.timer` and `avraxe-native-operator` are active;
    the operator was restarted onto d1a6e2f.
- **Embeddings**:
  - The TEI CPU server is healthy and uses 265 MiB.
  - All 23 memories are embedded with BGE-small (384-d, 0 remaining).
  - The app logs `semanticRecall: true`; the profile is `semantic-first` with a distance cutoff of 0.8.
- **Red-team**: `avraxe-sandbox-kali:1` is built. No tenant holds the `kali` grant; the owner grants
  it per tenant, and engagements require an explicit scope and window.
- **Resources**:
  - Disk is at 84% (32 GB free).
  - Avraxe services use ~600 MiB of RAM.
  - Sentinel containers are healthy and were not touched.
- **Open, external only**: the blockers listed above (DNS/HTTPS, Telnyx, Hermes credential,
  model API keys, KVM, firewall for raw scanning). No internal objective is outstanding.

### 2026-12-13: embedding benchmark and rollout (Claude)

- **Benchmark**: BEIR SciFact plus distractors at 25k, 100k and 250k, on CPU only
  (`docs/results/embeddings/README.md`). Recall@10 with BGE-small and semantic-first:
  - 25k: 72.41 (potion 67.00)
  - 100k: 65.86 (potion 60.17)
  - 250k: 62.33 (potion 56.33; lexical-only production 52.97)

  Dense-only BGE reaches 65.82 at 250k but stays a benchmark profile.
- **Cost**:
  - HNSW p95 is 234 ms at 250k on a contended host.
  - The 250k encode ran at ~36 passages/s with a 293 MB peak RSS.
  - The TEI server uses ~280 MB with a 1-CPU limit.
  - At 250k, the HNSW index is 482 MB and the `memory_versions` total is 1.6 GB.
- **Change**:
  - `AVRAXE_VECTOR_MAX_DISTANCE` now reaches the containers, so production uses the
    cutoff (0.8) that was benchmarked.
  - `recoveryMetrics.tasksServedByFallbackModel` is added.
- **Decision**: enable BGE-small with semantic-first. Rollback: unset the two settings, and
  `AVRAXE_EMBEDDINGS=0 scripts/deploy.sh`.

### 2026-12-13: PR #31 (Claude, after Codex handover)

- **Recovered**: #29/#30 (Codex) were already merged and deployed as ef617dd. Verified health,
  objectives (3 VERIFIED_COMPLETE) and Sentinel, and restarted the native operator onto ef617dd.
- **Built** (branch `claude/embedding-migration`):
  - versioned embeddings (021);
  - model providers, discovery, pricing and fallback (022);
  - security engagements and scoped egress (022);
  - Kali profile;
  - the CPU embedding server;
  - CI coverage for each.
- **Tests**: 126/126 (was 116); shellcheck clean. The Kali image is verified under sandbox
  constraints. The embedding server was verified in an isolated staging project: healthy,
  401 without its key, no internet, non-root, read-only.
- **Benchmarks**: see `docs/results/embeddings/` and the section below.
- **Resources**: Kali image ~630 MB (built only on request); TEI image ~940 MB and model
  ~130 MB (only when enabled); TEI uses ~280 MB RAM and ≤1 CPU.

### Voice transport continuation

Production inspection confirmed `d1a6e2f` on both ready replicas, migrations
021–022, and an active native operator. Main includes the documentation merge
`0a1e445`. The healthy BGE-small server used 264.7 MiB with a one-CPU limit.
The application reports semantic-first retrieval. The retained BEIR benchmark
reports 52.97% lexical Recall@10 and 62.33% BGE semantic-first Recall@10 at 250k,
with 234 ms p95 for the latter. These are benchmark measurements.

| Capability | Classification | Evidence or dependency |
|---|---|---|
| Speech transcription and synthesis | Implemented and tested, awaiting configuration | Agent-scoped HTTP endpoints and mocked provider acceptance |
| WebRTC, streaming conversation, and telephone call media | Not implemented | Separate media transport work remains |
| Telephone number assignment and SMS | Partially implemented | Existing signed event routing and SMS adapter require valid Telnyx credentials and public ingress |
| Provider catalog and fallback | Operational in production for configured runtimes | Owner-managed encrypted provider credentials and full provider health coverage remain implementation work |
| Shared CSP stores and remote Git automation | Partially implemented | Reference CSP file-store exchange and reviewed Git import/export are available |
| Hardware-accelerated VM workstations | Blocked by external infrastructure | VPS lacks KVM |
| Isolated security workspace | Operational in production for scoped use | Kali image present. This release leaves security assessment automation and Sentinel operations outside its changes |

Enable speech with an OpenAI credential in `secrets/voice_key` and explicitly
selected `AVRAXE_VOICE_TRANSCRIPTION_MODEL` and `AVRAXE_VOICE_SYNTHESIS_MODEL`.
Set the agent's communication channel to `voice` and assign a supported synthesis
voice. POST supported audio to `/api/agents/AGENT_UUID/voice/transcribe`. Submit
the transcript to the existing chat endpoint with the desired thread key.
POST the completed chat task ID to `/api/agents/AGENT_UUID/voice/speech`
to obtain MP3. Audio bytes are bounded and processed in memory.
