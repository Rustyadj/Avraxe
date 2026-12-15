# Owner full access from ChatGPT

The owner-level gateway credential (the token in the "Avraxe OS" ChatGPT Site) reaches everything on
this server. Operators and other principals never see these tools.

| Tool | What it does |
|---|---|
| `host_run_command` | Any shell command as root (`bash -lc`). Waits up to 55 s, then returns a job ID. |
| `host_agent_task` | Claude Code or Codex as root with every tool, carrying out an instruction end to end. |
| `host_job_status`, `host_job_cancel`, `host_jobs_list` | Follow, stop and list those jobs. |
| `icfops_list_tools`, `icfops_call` | Every ICFOps (MobileOps) MCP tool as the owner admin; writes and admin-only tools run immediately. |
| `icfscope_request` | The ICFScope API (`/api/...`) with a server-minted session. |
| `os_api_request` | Any Avraxe OS `/api/...` route as the owner. |

Hermes agents (Lisa, Nathan) are reached with the existing `message_agent` / `assign_task` tools.

## Pieces

- `avraxe-host-ops.service` (host, root, unsandboxed) listens on `172.16.4.1:8791`, key
  `/opt/avraxe/secrets/host_ops_key`. The app container reads the same key (`secrets/host_ops_key`) and
  `AVRAXE_HOST_OPS_URL=http://172.16.4.1:8791` from `.env`.
- ICFOps: MobileOps identity `avraxe-owner` (MobileOps `OWNER_MCP_TOKEN_SHA256` + `OWNER_MCP_ADMIN_ID`);
  the raw token is `/opt/avraxe/secrets/icfops_owner_token`.
- ICFScope: `/etc/avraxe-host-ops.env` sets `AVRAXE_ICFSCOPE_USER` (an existing ICFScope user).
- Audit: `/var/log/avraxe-host-ops.jsonl` (commands, agent instructions, proxied calls); gateway calls
  are also in `voice_audit`. Output returned to ChatGPT passes the gateway's secret redaction.

## Risk and revocation

Whoever holds the gateway token, or controls the owner's ChatGPT session, is root on this host.
ChatGPT still shows its own approval for write tools. To revoke: `systemctl disable --now avraxe-host-ops`
(server tools then answer HOST_UNREACHABLE), and disable `avraxe-owner` in MobileOps by unsetting its
env. Rotate by regenerating `host_ops_key` and redeploying.
