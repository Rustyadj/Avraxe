# Execution infrastructure API

The contract between the execution kernel (`src/operations`, owned by the kernel work)
and the isolated execution environments (`src/sandbox`, owned by infrastructure). The
kernel decides *what* to run and verifies results. The sandbox broker decides *how*
it runs: isolation, limits, network, credentials and audit. Neither re-implements the
other. The kernel's `workspace.file.verify` (src/operations/workspace.ts) is the first
capability on this contract. A capability that needs a shell, files or a browser calls the broker through
`src/sandbox/client.ts`; it never talks to Docker.

## Desktop connectors

Operating owner-enrolled Windows/Linux computers (outbound signed link, grants, audit,
emergency revoke) is specified in [DESKTOP_CONNECTORS.md](DESKTOP_CONNECTORS.md) (contract `avraxe-device-v1`).

## Topology

```
app / worker ──(internal "sandbox" network, bearer token)──▶ sandbox-broker ──(docker.sock)──▶ sandbox containers
                                                                                    │ network none
                                                                                    └─ /run/egress/proxy.sock ─▶ sandbox-egress ─▶ internet (80/443)
```

- `sandbox-broker` is the only Avraxe process with the Docker socket. It builds every
  container spec itself; a request can only choose among values the policy allows.
- A sandbox runs with **no network interface but loopback**, a read-only root
  filesystem, all capabilities dropped, `no-new-privileges`, an init process, pid,
  memory and CPU limits, a tmpfs `/tmp`, and uid 10002. `/workspace` is a named
  volume per tenant and workspace name; it outlives sessions.
- A session granted `network: "egress"` gets the egress proxy's Unix socket mounted;
  `HTTP(S)_PROXY` point at `127.0.0.1:3128` inside the sandbox (forwarded to the
  socket). The proxy authenticates the session (HMAC of the session id), allows only
  ports 80/443 (`AVRAXE_EGRESS_PORTS`), resolves the name itself and connects only
  to public addresses: private, loopback, link-local, CGNAT, metadata and every
  address of this host are refused, including names that resolve to them.
- Runtime: Docker's default (runc). `AVRAXE_SANDBOX_RUNTIME=runsc` switches to gVisor
  once the owner has installed it (see "Owner decisions" in BUILD_STATE.md).

## Client

```ts
import { sandboxClientFromEnv, SandboxError } from "../sandbox/client.ts";
const sandbox = sandboxClientFromEnv();   // null when AVRAXE_SANDBOX_URL is unset
const session = await sandbox.openSession({ tenantId: principal.tenantId, agentId, workspace: "default" });
const r = await sandbox.exec(principal.tenantId, session.sessionId, { argv: ["git", "status"], timeoutMs: 60_000 }, ctx.signal);
```

The broker trusts the `tenantId` and `agentId` it is given. **Callers must pass the
authenticated principal's tenant and the agent the operation runs for**, never values
from model output or request bodies.

| Method | HTTP | Notes |
|---|---|---|
| `health()` | `GET /v1/health` | Docker, runtime, egress and per-profile availability. `GET /healthz` is unauthenticated liveness. |
| `profiles(tenantId?)` | `GET /v1/profiles` | `shell`, `browser`, `agents`; with a tenant, whether each is permitted. |
| `limits(tenantId)` | `GET /v1/limits` | The tenant's effective policy. |
| `openSession({tenantId, agentId, workspace?, profile?, network?, memoryMb?, cpus?, pids?, ttlSeconds?, reuse?})` | `POST /v1/sessions` | With `reuse: true`, an idle session for the same tenant, agent, workspace, profile and network is returned instead of a new one. |
| `listSessions(tenantId)` / `getSession` / `closeSession` | `GET`/`DELETE /v1/sessions[/:id]` | Session ids are UUIDs. Another tenant's session is `404`, indistinguishable from absent. |
| `exec(tenantId, sessionId, {argv, cwd?, env?, secrets?, timeoutMs?, maxOutputBytes?}, signal?)` | `POST /v1/sessions/:id/exec` | `argv` only, no shell parsing. Killed at `timeoutMs` (`timedOut`, exit 137). Output capped (`stdoutTruncated`). `secrets` are names injected as env vars for this exec only and redacted from its output. |
| `writeFile` / `readFile` | `PUT`/`GET /v1/sessions/:id/files` | Paths are relative to `/workspace`; `..` escapes are refused. Size limit `maxFileBytes`. |

`ExecResult.terminated` means the broker's own deadline destroyed the sandbox: open
a new session (the workspace persists). `ExecResult.overQuota` means the workspace
exceeds `maxWorkspaceMb`; further writes are refused until files are removed.

### Errors → kernel failure causes

`SandboxError.failureCause` maps broker errors onto `FailureCause` in
`src/operations/registry.ts`, so capabilities can classify without parsing messages:

| HTTP | code | failureCause | Meaning for recovery |
|---|---|---|---|
| 400, 413 | `BAD_REQUEST`, `FILE_TOO_LARGE` | `insufficient_context` | Fix the request; another approach may work. |
| 401 | `UNAUTHORIZED` | `security` | Misconfiguration; do not retry. |
| 403 | `POLICY_DENIED` | `authorization` | The tenant's policy forbids it; owner action needed. |
| 404 | `NOT_FOUND` | `technical` | Session gone (reaped, expired, restarted): open a new one. |
| 429, 503, 507, 0 | `QUOTA_EXCEEDED`, `*_UNAVAILABLE`, `WORKSPACE_QUOTA`, `BROKER_UNREACHABLE` | `tool_unavailable` | Retry later or choose an approach without the sandbox. |
| 502 | `RUNTIME_ERROR` | `technical` | Docker failed; retryable. |

## Policy

`config/sandbox-policy.json` (created from `deploy/sandbox/policy.json` on first
deploy). Strict JSON: unknown keys are errors. Reload: `docker compose -p avraxe kill -s HUP sandbox-broker sandbox-egress`;
an invalid file is rejected and the previous policy stays in force.

Tenants not listed get `default`: **shell only, no network, no tool secrets**, 4
sessions, 1 GB / 1 CPU / 256 pids each, 10 min per exec, 1 MB output, 10 MB files,
2 GB workspace. A tenant entry overrides only the keys it names:

```json
"tenants": { "<tenant uuid>": { "profiles": ["shell", "browser"], "network": ["none", "egress"], "secrets": ["GITHUB_TOKEN"] } }
```

Granting `egress`, `browser`, `agents` or a secret is an owner decision, made in this file.

Further limits: `maxProcesses` (managed processes per workspace, 4), `maxTotalMemoryMb` /
`maxTotalCpus` (summed over the tenant's live sessions, 2048 / 2), and `egressAllow` (hosts an
egress session may reach: `"example.com"`, `"*.example.com"` or `"*"`; enforced by the egress
proxy per tenant). `global.sandboxCpuShares` (512) gives every sandbox half the CPU weight of
the services, so under contention agent and benchmark workloads yield to the API, worker and
database. A tenant entry may start from a named bundle with `"preset"`; the built-in `owner`
preset grants every profile, egress and larger quotas, but **no secrets** — those are still
listed one by one:

```json
"tenants": { "<owner tenant uuid>": { "preset": "owner", "secrets": ["ANTHROPIC_API_KEY"], "egressAllow": ["api.anthropic.com"] } }
```

## Tool credentials

A secret named `GITHUB_TOKEN` is the file `secrets/tools/GITHUB_TOKEN` (owner 10001,
mode 0400, created by root on the host). It is readable only by the broker, injected
only into an exec that names it and whose tenant's policy lists it, never written to
the sandbox filesystem, and replaced by `[REDACTED:GITHUB_TOKEN]` in returned output.
Agents never see the credential store.

## Managed processes, MCP servers and streaming (v2)

Every sandbox runs `agentd` (stdlib Python, `deploy/sandbox/agentd.py`) as its main process.
It supervises long-running processes whose specs live in the workspace
(`/workspace/.avraxe/procs/<name>/`), so they survive a session: **a new session on the same
workspace restarts them**, re-injecting their secrets from the broker. Only one session per
workspace controls processes; a second one is passive (`GET` works, control is `409 CONFLICT`).
Sandboxes from images without agentd report `supervising: false` and refuse process calls with
`503 PROCESSES_UNAVAILABLE`; exec and files are unaffected.

| Method | HTTP | Notes |
|---|---|---|
| `execStream(t, s, req, onEvent, signal?)` | `POST /v1/sessions/:id/exec/stream` | NDJSON: `output` events as produced (secrets redacted), then one `exit`. |
| `startProcess(t, s, {name, argv, kind?, restart?, maxRestarts?, cwd?, env?, secrets?, stdin?})` | `POST /v1/sessions/:id/processes` | `kind: "mcp"` is a stdio JSON-RPC server. `restart`: `never`, `on-failure` (default), `always`; past `maxRestarts` the state is `gave-up`. |
| `listProcesses` / `getProcess` | `GET /v1/sessions/:id/processes[/:name]` | State, pid, exit code, restarts, secret *names*, log sizes. |
| `stopProcess(…, remove?)` / `restartProcess` | `DELETE` / `POST …/processes/:name[/restart]` | `remove` also deletes the spec, so it is not restarted later. |
| `writeStdin` | `POST …/processes/:name/stdin` | Raw bytes (`dataBase64`). |
| `mcp(t, s, name, message, timeoutMs?)` | `POST …/processes/:name/mcp` | One JSON-RPC message; a request resolves with the response matched by id, a notification with `null`. Any line protocol works: MCP, Codex app-server, ACP. |
| `processLogs` / `followLogs` | `GET …/processes/:name/logs` | Byte-offset slices; with `waitMs`, an NDJSON follow ending in an `end` event carrying `nextOffset`. |

## Agent runtimes (profile `agents`)

`avraxe-sandbox-agents:1` (built with `AVRAXE_SANDBOX_AGENTS=1 scripts/deploy.sh`, then rebuilt on
every deploy) carries pinned CLIs under the same isolation as every sandbox. `agent-runtimes`
inside it prints installed versions, accepted credential variables and which are present
(names only), and the commands below.

| Runtime | One-shot | Protocol endpoint (run as a `kind: "mcp"` process) | Credential tool secrets |
|---|---|---|---|
| Claude Code 2.1.337 | `claude -p … --output-format stream-json --verbose` | `claude mcp serve` (MCP; Bash, Read, Edit, …) | `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` |
| Codex 0.174.0 | `codex exec --json --skip-git-repo-check …` | `codex app-server` (Codex JSON-RPC). `codex mcp-server` needs a TTY in this release. | `OPENAI_API_KEY` or `CODEX_API_KEY` |
| Hermes 0.19.0 | `hermes -z …` | `hermes mcp serve` (MCP) and `hermes acp` (Agent Client Protocol) | `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `NOUS_API_KEY` |

A runtime needs `network: "egress"` and its provider host in `egressAllow` to reach a model.
Bump versions deliberately in `deploy/sandbox/agents.Dockerfile`; Dependabot does not see them.

## Audit and recovery

- Every session open/close, exec (argv, exit code, duration, byte counts, secret
  *names*), file write/read, policy denial and egress connection (host, port, resolved
  IP, decision, bytes) is a JSON line in the `sandbox_audit` volume
  (`sandbox-YYYY-MM-DD.jsonl`, `egress-YYYY-MM-DD.jsonl`), kept `AVRAXE_SANDBOX_AUDIT_DAYS` (90).
  Process start/stop/restart/recovery, stdin writes (byte counts) and MCP calls (method, tool
  name, duration) are audited the same way. Output content and secret values are never logged.
- Sandboxes carry labels; a restarted broker adopts the running ones (`recovered: true`),
  so a broker restart or deploy does not interrupt agents. Containers left exited are removed.
- A reaper closes sessions idle longer than `idleTtlSeconds` (30 min) or older than
  `maxTtlSeconds` (24 h). Workspaces are kept; they are part of the daily volume snapshot.

## Verified (staging, 2026-12-07)

`test/e2e/sandbox-smoke.mjs` (also in CI) and manual runs: uid 10002, CapEff 0,
NoNewPrivs 1, read-only rootfs, only `lo`; 2 s timeout kills `sleep 30`; 1 KB output
cap of 5 MB; 400 forks hit the pid limit; a 900 MB allocation is OOM-killed under a
512 MB limit; traversal refused; cross-tenant exec 404 and same workspace name isolated
per tenant; default policy denies egress, browser and secrets; workspace persists across
sessions; egress session reaches https://example.com (200) and is refused (403) for the
host's public IP, the Docker gateway, 169.254.169.254, a name resolving to 127.0.0.1 and
port 22; forged proxy credentials get 407; bypassing the proxy has no route; secret
injected and redacted, absent from the next exec; headless Chromium rendered
example.com and saved a 71 KB PNG; broker restarted during a deploy adopted 2 live sessions.
