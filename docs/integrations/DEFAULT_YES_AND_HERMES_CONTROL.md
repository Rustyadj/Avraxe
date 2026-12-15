# DEFAULT YES and the Hermes control plane

```
OWNER → ChatGPT voice / Avraxe UI → Avraxe control plane → runtime (Claude Code, Codex, Hermes) → model + tools
```

## DEFAULT YES (`default-yes/1`)

One directive, `DEFAULT_YES_DIRECTIVE` in `src/recovery/policy.ts` (the old `RESOURCEFULNESS_DIRECTIVE`
name points at it). It is applied centrally, so every existing and future agent inherits it:

| Where | How |
|---|---|
| Task execution (every runtime) | worker system prompt, after the agent's own identity and style |
| Objectives, native commands | same constant |
| Execution jobs on the host | in the agent's instruction |
| Hermes agents | system prompt of every Avraxe turn, plus a marked block in their `SOUL.md` (survives restarts) |
| Task records | `output.directive = "default-yes/1"` |

**Outcome classification** (`classifyOutcome`): technical failure, missing information, missing dependency,
tool failure, permission issue, capability limitation, mandatory restriction, genuine impossibility.
Recoverable kinds get up to two recovery rounds (`recoveryPrompt`): find the root cause, try at least two
other approaches, verify. Mandatory restrictions, permission issues and impossibility are never re-prompted;
they are recorded (`output.outcome`) and reported as they are. At-most-once runtimes (Hermes acts on its
own) are not re-prompted automatically. Rounds are in `output.recovery` and `task.recovery_round` events.

## Execution from ChatGPT

- `message_agent` is conversation. `assign_task`, `delegate_task` and `take_the_wheel` are execution for the
  owner (`execute`, default true for owner when the agent can execute; never for operators or agents).
- Claude Code / Codex execute-tasks run on the host through `avraxe-host-ops` as a full-tool agent; the
  task completes only when the job exits 0, with `executionEvidence` (job ID, exit code, seconds,
  `verified` when the report has a VERIFIED RESULT section). Cancelling the task cancels the job.
- A tool-less chat turn that answers `EXECUTION REQUIRED` is carried out on the host automatically when an
  owner asked (this was the "Claude Code has no terminal" gap).
- Hermes execute-tasks run in Hermes' own tool-enabled runtime.
- Authorization is checked when the task is created (owner, tenant-wide) and again before execution.

## Hermes control plane

Host side: `src/runtimes/hermes-control.ts` (in `avraxe-host-ops`). Gateway tools (owner only):

- `hermes_agents`: discovery of every `hermes-agent` container: state, health/version, model/provider,
  CPU/memory, DEFAULT YES installed, connected to Avraxe, Avraxe agent record.
- `hermes_control` actions: `start`, `stop`, `restart` (waits for readiness), `set_model`, `connect`, `cli`
  (`hermes <args>`: cron, skills, sessions, status, config…).

`connect` registers the agent in Avraxe if needed, issues it an **agent-bound operator identity**, writes the
DEFAULT YES block into `SOUL.md` and an `avraxe` MCP server into `config.yaml`, then retires that agent's
older identities. Only marked Avraxe blocks are touched; each change is backed up first to
`<data>/backups/avraxe/<time>/`. Model, personality, memory, sessions, skills and other MCP servers are not
changed. Restart the agent to load it.

With its identity, a Hermes agent's `avraxe` MCP tools are: its own memory (`memory_recall`,
`memory_history`, `remember`, `memory_correct`), sharing to organization memory (`remember` with
`organization: true`, kept at agent trust with provenance), and reaching other agents (`list_agents`,
`get_agent_status`, `message_agent`, `assign_task`, `get_task_status`, `list_tasks`, `system_health`;
messages are attributed "[From agent X]"). It cannot see other agents' private memory, use admin or host
tools, or request execution.

Disconnect: remove the marked block from `config.yaml` (and `SOUL.md`) or restore the backup, then disable
the principal "Hermes <name> agent identity".
