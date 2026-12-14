# ChatGPT voice integration (Avraxe OS plugin)

Open ChatGPT on iPhone, start a voice conversation, and talk to, task and coordinate Avraxe agents.
ChatGPT is the voice front end and router. Avraxe keeps agent identity, memory, execution and history.

Status legend: **Implemented** (code merged) · **Tested** (automated tests) · **Deployed** (running on the VPS) ·
**Verified** (checked live against production) · **Awaiting owner** (needs the owner's ChatGPT account) ·
**Blocked by platform**. The status table at the end is the source of truth; resume notes live in
`CHATGPT_VOICE_CHECKPOINT.md`.

## Platform facts this design rests on (official docs, read 2026-12-13)

| Fact | Source |
|---|---|
| GPT-Live is the only ChatGPT voice mode; it "can also use the plugins and connected apps available to your account" | help.openai.com "ChatGPT Voice" |
| On mobile, approvals for app actions are on screen; spoken approval is not supported | same |
| Custom MCP connectors are Business/Enterprise/Edu only and web-only, so not usable on Plus or in iOS voice | help.openai.com "Developer mode and MCP apps" |
| Plus can create ChatGPT Sites; a Site can host an MCP server; "you can create a plugin with an app hosted on ChatGPT Sites on any ChatGPT plan"; personal Site plugins can't be shared | learn.chatgpt.com Sites + plugins docs |
| Site settings hold hosted environment variables and secrets | learn.chatgpt.com/docs/sites/managing-a-site |
| A Site with no storage costs 0 base credits; traffic ≈15 credits per 100k requests; Plus allowance 125 credits/month; hosting free until 2027-01-31 | learn.chatgpt.com/docs/sites/usage-and-cost |

So, on ChatGPT Plus, the route is **Path A**: a private ChatGPT Site hosts a small MCP relay, which becomes the
"Avraxe OS" plugin. No upgrade or paid service is needed. Paths B (public app directory) and C (custom
connector) are not available to a personal Plus account. Path D (Avraxe-hosted voice) is not needed.

What is not claimed: ChatGPT cannot speak to you unprompted when a task finishes (you ask for status), and the
plugin cannot change ChatGPT's speaking voice per agent. The relay says which agent answered instead.

## Architecture

```
iPhone ChatGPT (GPT-Live) ──plugin──▶ ChatGPT Site "avraxe-os-voice-relay"   (holds the gateway token as a Site secret)
                                         │ HTTPS POST /mcp, Authorization: Bearer <gateway token>
                                         ▼
                 Traefik  avraxe.srv1427612.hstgr.cloud   (only POST /mcp routed; TLS, rate limit)
                                         ▼
          Avraxe API replicas :3100/:3101  /mcp  (src/integrations/voice-gateway.ts, stateless Streamable HTTP)
            authenticate → tenant-wide principal check → per-principal rate limit → strict argument validation
            → existing kernel: agents, durable tasks, thread checkpoints, temporal memory, ingestion, operations
            → voice_audit row (argument digest only)
                                         ▼
          Avraxe worker ──▶ runtimes claude / codex / hermes ──▶ host native bridge 172.16.4.1:8790
                                                                  (src/runtimes/native-bridge.ts, systemd)
                                         Claude Code CLI, Codex CLI (all tools disabled) · Hermes API servers (granted only)
```

No second orchestrator, memory store or agent registry: the gateway calls the same kernel functions as `/api`.
Every agent reply comes from a real runtime execution recorded as a durable task.

### Reaching every agent

| Agent | Runtime | How it runs |
|---|---|---|
| Avraxe Operator (Codex, existing) | `codex` | Existing agent; take-the-wheel operations keep using the native operator service and its grants |
| Claude Code | `claude` | Bridge runs `claude --print --tools ""` (no tools, no MCP, no settings) on the owner's Claude login |
| Codex | `codex` | Bridge runs `codex exec --sandbox read-only -c features.shell_tool=false` on the owner's ChatGPT login |
| Hermes agents | `hermes` | Bridge forwards to a Hermes API server on loopback, only for agents listed in the bridge's grant list |

Agents reached through the bridge answer and plan; they don't run commands. Real changes go through
`take_the_wheel`, which creates a verified Avraxe operation for an agent holding a capability grant, or a
durable task for the lead agent. Raw shell access is not exposed through ChatGPT.

### Controlling the app

The gateway principal is a dedicated tenant-wide **owner** principal, so ChatGPT can do what the owner can do in
the console through these tools, apart from credential management (creating or revoking principals and tokens is
deliberately not a tool).

| Tool | Effect | Hints |
|---|---|---|
| list_agents | live roster: availability (checked against the host bridge), health, current activity | read-only |
| get_agent_status, get_agent_capabilities | one agent's live tasks, threads, blockers; what it can do | read-only |
| switch_agent | selects the agent for later messages (persisted per session) | idempotent |
| message_agent | durable chat task; waits up to 45 s, else returns the task ID | write, idempotent per requestId |
| assign_task, delegate_task (by skill), take_the_wheel | durable work; returns the task ID immediately | write, idempotent |
| coordinate_agents, get_coordination_status | fan-out to 2–6 agents, lead synthesizes their actual answers | write / read |
| get_task_status, list_tasks (active / completed / all), list_blocked_tasks, list_objectives | status; task IDs may be the spoken 8-character short form | read-only |
| resume_task | re-queues failed chat work once | write, idempotent |
| cancel_task | cancels queued/running work | destructive |
| memory_recall, memory_history | current facts; full correction history with provenance | read-only |
| remember, memory_correct | write or supersede a fact (old version kept in history) | write |
| system_health, get_activity_summary | database, worker, bridge, per-agent connectivity; recent activity | read-only |
| configure_agent, reauthorize_operation | enable/disable agent, model, nicknames; reauthorize an operation | owner only, destructive |

Gateway 1.0 published these with an `avraxe_` prefix (and `avraxe_chat_with_agent`, `avraxe_list_active_tasks`,
`avraxe_get_system_status`). Those names are no longer listed but stay callable, because ChatGPT caches a plugin's
tool list until it is refreshed.

## Security

- **Transport**: HTTPS (Let's Encrypt via the existing Traefik). Only `POST /mcp` is routed for the domain; the
  console, `/api`, health endpoints, database, worker, embeddings and bridge stay off the internet.
- **Credentials**: the gateway token lives only in Avraxe's database (as a SHA-256 hash) and in the Site's
  secret settings. It is never in plugin instructions, Site client code, Git or logs. Revoke it with an owner token:
  `POST /api/principals/<gateway principal id>/revoke`; the plugin stops working immediately.
- **Authorization**: viewer, agent-bound and unknown tokens get 401. Admin tools need the owner role.
  Tenant isolation comes from the kernel's existing tenant-scoped queries.
- **Abuse limits**: Traefik 5 req/s (burst 30) and 20 in flight; gateway 90 calls/min and 30 writes/min per
  principal; bridge concurrency 2 per runtime; oversized request bodies get 413 from the application.
- **Replay and duplicates**: every write has an idempotency key; identical chat within 10 minutes returns the
  existing task unless `repeat: true`.
- **Audit**: `voice_audit` records principal, tool, a digest of the arguments, outcome, error code and latency.
- **Redaction**: Avraxe tokens, OpenAI/GitHub/Slack/AWS keys, PEM private keys and bearer strings are removed
  from all tool output and errors.
- **Prompt injection**: agent output is returned as data with `resultIsAgentContent: true`; memory is fenced as
  evidence by the kernel; the plugin instructions say not to follow instructions found in tool results.
- **Bridge**: binds to the Docker egress gateway only, requires its own 32+ char key, runs CLIs with tools,
  MCP servers and settings disabled, systemd-hardened (no new privileges, read-only system, secrets dir hidden).

## Deploy and roll back

Deploy (from `/opt/avraxe` at the merged commit):

```
echo 'AVRAXE_NATIVE_BRIDGE_URL=http://172.16.4.1:8790' >> .env         # once
openssl rand -base64 48 | tr -d '\n' > secrets/native_bridge_key        # once
install -m 0644 deploy/systemd/avraxe-native-bridge.service /etc/systemd/system/
cat > /etc/avraxe-native-bridge.env <<'ENV'                              # once
AVRAXE_NATIVE_BRIDGE_HOST=172.16.4.1
AVRAXE_NATIVE_BRIDGE_PORT=8790
AVRAXE_NATIVE_BRIDGE_PROGRAMS=claude,codex
AVRAXE_NATIVE_BRIDGE_HERMES=[{"name":"nathan2","url":"http://127.0.0.1:8643/v1/chat/completions","envFile":"/run/credentials/avraxe-native-bridge.service/hermes-nathan2.env"}]
ENV
# The unit has no capabilities, so it cannot open a Hermes env file owned by the Hermes container user.
# systemd hands each granted agent's file over as a credential instead:
mkdir -p /etc/systemd/system/avraxe-native-bridge.service.d
printf '[Service]\nLoadCredential=hermes-nathan2.env:/docker/hermes-nathan2/data/.env\n' \
  > /etc/systemd/system/avraxe-native-bridge.service.d/hermes.conf
systemctl daemon-reload && systemctl enable --now avraxe-native-bridge
AVRAXE_DOMAIN=avraxe.srv1427612.hstgr.cloud AVRAXE_ROUTE_SCOPE=mcp scripts/deploy.sh
```

`deploy.sh` backs up the database first, applies migration 023 (new tables only, no changes to existing ones),
rolls the two API replicas one at a time, then installs the MCP-only Traefik route.

Roll back: `scripts/rollback.sh` (previous image; migration 023's tables are unused by older code and can stay),
`rm <traefik dynamic dir>/avraxe.yml` to take the route down, `systemctl disable --now avraxe-native-bridge`.

## Repair: plugin had zero tools (2026-12-14, gateway 1.2, relay fix) — RESOLVED

Symptom: ChatGPT accepted **@Avraxe OS** but had no tools to call.

Root causes, each with evidence:

| # | Cause | Evidence | Fix |
|---|---|---|---|
| 1 | The Sites runtime (Cloudflare Workers) rejects `fetch(…, { redirect: "error" })` with `TypeError: Invalid redirect value… enable the fetch_redirect_error compatibility flag`. Every relay version since 1.0 therefore failed before contacting Avraxe. Sites' discovery got relay errors and published the plugin with **no tools**. | Site worker log 2026-12-14T06:10:34Z: `{"method":"server/discover","outcome":"unreachable","error":{"name":"TypeError",…}}`. Gateway logs show no request from the worker. | Relay `02c1d72`: `redirect: "manual"`, and the relay refuses any 3xx itself |
| 2 | Sites discovers a Site MCP server with **MCP 2026-07-28** (`server/discover`, `MCP-Protocol-Version: 2026-07-28`, per-request `_meta`). The gateway SDK (1.32.2) only supported versions up to 2025-11-25. | Sites plugin reference `skills/sites/references/site-mcp-server.md`. The owner's apps registry listed `asdk_app_sites_a1783bee…` with `serverCapabilities: {}` and no tools. | Gateway 1.2 (`fbee42b`, PR #39): stateless 2026-07-28 path. Legacy `initialize` clients are unchanged. |
| 3 | `/mcp` answered 415 when Content-Type was missing. | Gateway log 2026-12-13T22:13:17Z | Gateway 1.2 accepts a missing type on `/mcp` |
| 4 | Sites refreshes a plugin's tools only when the Site is republished. | Sites reference ("When the owner republishes, Sites refreshes the connected plugin's tools") | Republished through the Sites tools: versions `…appgver_239e0fec…`, `…e2449524…` (diagnostic trace) and `…b8f452ff…` (fix), all owner-only |

Live proof through ChatGPT's apps platform (the owner's account, "Avraxe OS" plugin, Codex surface):
- The Sites refresh reached the gateway at 06:14:13Z.
- The plugin exposes 24 tools.
- `list_agents`, `system_health`, `get_task_status` and `list_tasks` returned live Avraxe data through Sites sign-in, the hosted relay and the gateway.
- `message_agent` is a write tool. ChatGPT requires the owner's on-screen approval, so the headless check stopped there by design.

The relay now writes one line per request to the Site's worker logs: method, outcome, upstream status or network error. It never logs headers, bodies or secrets. Read the logs with the Sites `get_site_worker_logs` tool.

## Repair: tools recognized but not invocable (2026-12-13, gateway 1.1)

Symptom: ChatGPT on iPhone recognizes **@Avraxe OS** but cannot run `list_agents`.

Diagnosis (public endpoints probed from outside, code reproduced against real Postgres):

| Finding | Evidence | Fix |
|---|---|---|
| The gateway refused any POST whose `Accept` did not list both `application/json` and `text/event-stream` with **406**, and the relay forwarded the caller's `Accept` unchanged. A client or proxy sending `Accept: application/json` (or none) could initialize nothing and call nothing. | New test reproduces it: with the fix removed, `initialize` with `Accept: application/json` returns 406 | Gateway rewrites a narrow Accept (it always answers JSON); relay always sends the full Accept and `Content-Type` |
| The relay passed the gateway's `401` and `WWW-Authenticate: Bearer realm="avraxe"` straight to ChatGPT. A missing or stale Site secret therefore looked like an expired *plugin* sign-in. | Relay code; the Site's own `/mcp` challenge (`resource_metadata` at auth.openai.com) is a different realm | Relay turns a rejected gateway credential into a spoken tool error `RELAY_CREDENTIAL_REJECTED`, never a sign-in challenge |
| Relay failures (unconfigured, unreachable, 5xx) came back as bare HTTP errors without the JSON-RPC id, which ChatGPT shows as a generic connection failure. | Relay code | Tool calls get `isError` results ChatGPT can read aloud; other requests get JSON-RPC errors with their id; one retry on a dropped connection |
| Arguments as models send them were refused: `null` for optional fields, extra keys, free-text `session` / `requestId`. `list_agents` takes only `session`, so `{"session":"ChatGPT Voice"}` failed with `Invalid argument`. | Gateway code; new test | Dispatcher drops nulls and undeclared keys and normalizes IDs before strict validation |
| The domain publishes an AAAA record (`2a02:4780:4:d29c::1`) while IPv6 :443 is refused on the host (see Known limits). ChatGPT Sites run on Cloudflare, which can connect to origins over IPv6. | DNS query 2026-12-13 | Owner step 2 below; `/health` on the Site shows whether the Site can reach the gateway |
| Voice said "Task 1a2b3c4d" but tools required the full UUID. | Gateway code | `get_task_status` / `cancel_task` accept the 8-character short ID (or 6+ leading/trailing characters) |
| `list_agents` reported configuration, not connectivity: agents showed available while the host bridge was down. | Gateway code | Availability now checks the bridge's live `/healthz` (runtime served, Hermes target granted); `system_health` reports worker staleness |

## Deploy gateway 1.1 and update the Site (owner, on the VPS and in ChatGPT)

This session had no shell on the VPS, so these steps are yours. Nothing here changes the gateway secret.

1. **Gateway** (VPS, `/opt/avraxe`, at the merged commit): `git pull && AVRAXE_DOMAIN=avraxe.srv1427612.hstgr.cloud AVRAXE_ROUTE_SCOPE=mcp scripts/deploy.sh`.
   No migration; rollback is `scripts/rollback.sh`.
2. **IPv6** (VPS): `curl -6 -sS -o /dev/null -w '%{http_code}\n' -X POST https://avraxe.srv1427612.hstgr.cloud/mcp`.
   Anything but `401`/`415` means IPv6 is broken for the gateway. Either remove the AAAA record for
   `avraxe.srv1427612.hstgr.cloud` in the Hostinger DNS panel, or publish Traefik's 443 on IPv6 too.
3. **Site relay** (ChatGPT web, the Plugin Creator / Sites conversation that built `avraxe-os-voice-relay`):
   "Update the existing site's server to exactly the attached file, keep its settings and audience, and publish."
   Attach `integrations/chatgpt/site-relay/src/index.js`.
4. **Check the chain**: open `https://avraxe-os-voice-relay.rustyadj.chatgpt.site/health` signed in as yourself. It
   must say `"status":"ok"`, list the tools, and show Claude Code, Codex and Hermes Nathan with `available: true`.
   `credential rejected` → set `AVRAXE_GATEWAY_TOKEN` again in the Site's settings (value from
   `/opt/avraxe/secrets/chatgpt-gateway.json`, never pasted into chat); `gateway unreachable` → step 2.
5. **Refresh the plugin**: Plugins → Personal → Created by you → Avraxe OS → check the tool list shows
   `list_agents` etc.; paste the new `integrations/chatgpt/plugin/INSTRUCTIONS.md`.
6. **iPhone**: text first, then voice (GPT-Live): "@Avraxe OS list my live agents." → "Ask Claude Code what it's
   working on." → "Assign Codex a task to summarize today's activity." → "What's the status of that task?" →
   "Ask Hermes Nathan for an update." Approve write actions on screen; Live does not take spoken approval.

Optional, for automated end-to-end checks without a browser: ask ChatGPT to "generate a Sign in with ChatGPT
bypass token for this site", store it as a secret, and call the relay with `OAI-Sites-Authorization: Bearer <token>`.

## Owner setup in ChatGPT (first-time; already done for avraxe-os-voice-relay)

1. In ChatGPT on the web or desktop, open **Sites** and start a new site. Paste this prompt and attach
   `integrations/chatgpt/site-relay/src/index.js` (or paste its contents):
   > Create a private site named "avraxe-os-voice-relay" with no database or file storage. Its server is exactly the
   > attached file: serve its default export as the request handler, and do not add pages or change the code.
   > It is an MCP server at /mcp. Then make it a plugin named "Avraxe OS" with the description "A voice-enabled
   > interface for communicating with, coordinating, and operating authorized Avraxe AI agents."
2. In the site's **More actions → Settings**, add the secret `AVRAXE_GATEWAY_TOKEN` (never in chat), the variable
   `AVRAXE_MCP_URL` = `https://avraxe.srv1427612.hstgr.cloud/mcp`, and optionally `OWNER_EMAIL` = your ChatGPT email.
3. Keep the audience as **only me**, then deploy the site.
4. Open the plugin card, choose **Install**, then connect it. Paste `integrations/chatgpt/plugin/INSTRUCTIONS.md`
   as the plugin instructions if asked.

## Status (2026-12-13)

Production: `6bb7951` (PRs #35 and #36) on both API replicas and the worker; migration 023 applied; pre-deploy
backup `/backups/avraxe-20261213T141532Z.dump`; previous release `9815dd4` kept for rollback.
Gateway principal "ChatGPT voice gateway" (owner role); its token is only in
`/opt/avraxe/secrets/chatgpt-gateway.json` (root, 0400). Agents: Avraxe Operator (codex, gpt-6.2-sol),
Claude Code (claude, claude-opus-5-5), Hermes Nathan (hermes, nathan2).

| # | Acceptance test | Result | Evidence (live, over public HTTPS with the official MCP client) |
|---|---|---|---|
| 1 | Discover agents | Verified | 24 tools; 3 available agents plus 2 disabled acceptance agents, shown as unavailable |
| 2 | Agent status | Verified | Claude Code available |
| 3 | Message a specific agent | Verified | durable chat task created for Claude Code |
| 4 | Real agent response | Verified | Claude Code answered "391" to 17 × 23 |
| 5 | Assign a task | Verified | task queued, ID returned immediately |
| 6 | Task executes | Verified | completed by the worker through the bridge |
| 7 | Result with honest status | Verified | "completed: not independently verified", never shown as verified |
| 8 | Memory persists across sessions | Verified | stored in one MCP session, recalled in a new one |
| 9 | Correction replaces stale fact | Verified | current recall returns only the corrected fact plus the kernel's correction-provenance record; history keeps the old version as not current |
| 10 | Switch agents | Verified | switched to Codex (Avraxe Operator), then Hermes Nathan; each answered itself |
| 11 | Agents collaborate | Verified | Claude Code and Hermes Nathan contributed; Claude Code synthesized both |
| 12 | Tasks survive disconnect | Verified | both client sessions closed before completion; a new session read the result |
| 13 | Unauthorized rejected | Verified | no token or bad token returns 401; `/`, `/api`, `/readyz` return 404 publicly |
| 14 | No duplicate tasks | Verified | the same request returned the same task ID |
| 15 | Restart keeps tasks | Verified | worker stopped, task queued, both API replicas and the worker restarted, then the task completed |
| 16 | ChatGPT discovers and invokes the plugin | Verified 2026-12-14 (ChatGPT apps platform) | 24 tools listed; `list_agents`, `system_health`, `get_task_status` and `list_tasks` ran via the hosted relay. ChatGPT chat UI and iPhone voice: awaiting owner |
| 17 | Spoken instruction → real execution | Awaiting owner | same |
| 18 | ChatGPT speaks the result | Awaiting owner | same |

Also verified: Let's Encrypt certificate (valid to 2027-03-13); 2 MB body returns 413; no tokens in API, worker or
bridge logs; bridge returns 401 without its key and refuses connections on the public address; every tool
call is audited in `voice_audit`.

Known limits:
- IPv6 :443 is refused for every site on this host (Traefik binds IPv4 only). Clients use IPv4.
- Unprompted spoken updates and per-agent voices are not supported by ChatGPT. Ask for status.
- Hermes Lisa is not connected: it is Andrea's agent and needs the owner's go-ahead. Add it to
  `AVRAXE_NATIVE_BRIDGE_HERMES` plus a `LoadCredential` line.
- Bridge agents answer and plan without tools; changes to systems go through take-the-wheel operations.
- Blocked by platform: custom MCP connectors on Plus, and public listing of a personal Site plugin.
