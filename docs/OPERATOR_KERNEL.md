# Autonomous execution kernel

Avraxe runs Take the Wheel on the same PostgreSQL queue as conversational tasks. The queue survives client disconnects, process restarts, and model changes. Conversation completion means that inference produced a response. Take the Wheel completion means that an independent verifier checked the registered operation's acceptance criteria and persisted supporting evidence.

## Operation API

| Request | Purpose |
| --- | --- |
| `GET /api/operations/capabilities` | Discover installed capability contracts, approaches, and verifier identifiers. |
| `POST /api/agents/{agentId}/operations` | Queue an objective using `mode: "take_the_wheel"`, an installed `capability`, and its `parameters`. Give retries an `idempotencyKey`. Use `runAt` for one scheduled execution or `threadKey` to associate an existing agent checkpoint with the run. |
| `GET /api/operations/{taskId}` | Read the stage, attempt history, and any independent evidence. |
| `POST /api/operations/{taskId}/reauthorize` | A tenant owner can reauthorize an operation awaiting authority. The existing approach and restart budgets still apply. |
| `POST /api/operations/{taskId}/promote` | A tenant owner records a reusable procedure from a verified run. The lesson links to the run and describes the successful strategy, independent verifier, and observed failure causes. |
| `PATCH /api/agents/{agentId}/model` | A tenant owner changes the agent's preferred model. The agent ID, credentials, memories and threads persist. Already queued chat tasks retain their original model binding. |
| `POST /api/agents/{agentId}/memory/contradictions` | Compare `content` to visible stored prose and return paired quotes for recognized opposing assertions. Optional `validAt` and `knownAt` use the existing temporal scope. |

An agent-bound operator token can submit tasks for its own agent. Workers recheck authority after dequeue and before dispatch and verification. A boundary denial stops alternative dispatch. Recoverable failures are classified by cause and audited. The durable policy requires investigating three distinct approaches and attempting two viable ones before normal recoverable escalation. If the installed catalog falls short, the task records the actual counts and the capability gap. At most five distinct approaches and five worker claims are allowed. Successful verification may finish the objective sooner.

The main lifecycle proceeds through `RECEIVED`, `UNDERSTOOD`, `PLANNED`, `EXECUTING`, `VERIFYING`, and `VERIFIED_COMPLETE`. Discovery and recovery add the corresponding research, recovery, replanning and retry states. Terminal outcomes include `BLOCKED` and `AWAITING_AUTHORIZATION`. PostgreSQL prevents successful operation completion without evidence linked to that task. An expired claimant cannot publish proof or perform a guarded memory write. The registry orders eligible strategies using independently verified successes and failures from recent runs by the same tenant, agent, and capability.

### Installed capability contracts

- `memory.verify` accepts required `content` and optional `source`, `factKey`, `validAt`, and `knownAt`. It can use lexical retrieval, an exact snapshot comparison, or a stable fact-key lookup. A separate authoritative read must match the acceptance criteria.
- `memory.capture` accepts `content`, `source`, and optional `factKey`. It writes agent-private semantic memory under a task-stable idempotency key. Recovery can read the durable receipt or reconcile an already matching record. Completion depends on reading the committed version.
- `http.health` is available when trusted service configuration provides `AVRAXE_HEALTH_TARGETS`. Each entry declares `tenantId`, `agentId`, `id`, and the exact URLs for `liveness`, `readiness`, `status`, and `acceptance`. The first three URLs must differ. The acceptance endpoint must return HTTP success and a top-level Boolean true at `field` (defaults to `ok`). Clients send a `target` identifier. The service uses configured URLs, rejects redirects, and independently checks the acceptance response.

The prose detector recognizes direct oppositions such as enabled versus disabled and exact same-unit differences for recognized quantities such as retention periods. It returns candidates with source quotations for review through the existing memory correction workflow.

## Hermes, Claude Code, and Codex

Each client connects to the same stdio MCP bridge from a local Avraxe checkout with dependencies installed. Start it with `node --experimental-strip-types /absolute/path/to/avraxe/src/cli.ts operator-mcp`. Set `AVRAXE_API_URL` to the Avraxe HTTPS origin or a loopback HTTP origin, and supply `AVRAXE_AGENT_TOKEN` through the client environment or secret manager. The server resolves the agent from that token. A client can reconnect with another token for the same agent and look up the durable task ID.

- **Hermes** supports a stdio entry under `mcp_servers` in `config.yaml`. Set `command: node`, the three command arguments above, and use environment references for both variables. [Hermes native MCP configuration](https://github.com/NousResearch/hermes-agent/blob/main/skills/autonomous-ai-agents/hermes-agent/references/native-mcp.md)
- **Claude Code** supports a local stdio entry in `.mcp.json` with `type: "stdio"`, `command`, and `args`. The `env` values can reference the environment variables using Claude Code's variable expansion. [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)
- **Codex** supports a `[mcp_servers.avraxe]` entry with `command`, `args`, and `env_vars = ["AVRAXE_API_URL", "AVRAXE_AGENT_TOKEN"]`. [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

The bridge exposes `avraxe_capabilities`, `avraxe_take_the_wheel`, and `avraxe_operation_status`. End-to-end tests use actual MCP stdio sessions against the Avraxe HTTP server. The three client installations and live model providers were outside these tests.
