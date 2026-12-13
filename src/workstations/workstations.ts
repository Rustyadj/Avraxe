import type { ServerResponse } from "node:http";
import { getAgent } from "../agents/agents.ts";
import type { Db } from "../db/pool.ts";
import { AppError, badRequest, conflict, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { SandboxError, type SandboxClient, type SandboxSession, type StreamEvent } from "../sandbox/client.ts";
import { text } from "../validate.ts";

type Profile = "shell" | "browser" | "agents";
export type Workstation = { provider: string; profile: Profile; workspace: string; verified_at: Date };
type Scope = { tenantId: string; agentId: string; profile: Profile; workspace: string };

/** A VM implementation must provide the same scoped session and cancellation contract. */
export interface WorkstationProvider {
  readonly id: string;
  open(scope: Scope): Promise<SandboxSession>;
  close(tenant: string, session: string): Promise<unknown>;
  probe(scope: Scope, session: string): Promise<void>;
  run(scope: Scope, session: string, command: string, output: (event: StreamEvent) => void, signal: AbortSignal): Promise<{ exitCode: number | null }>;
}

export function containerWorkstations(broker: SandboxClient): WorkstationProvider {
  return {
    id: "container",
    open: (scope) => broker.openSession({ ...scope, network: "none", ttlSeconds: 120, reuse: false }),
    close: (tenant, session) => broker.closeSession(tenant, session),
    async probe({ tenantId }, session) {
      const result = await broker.exec(tenantId, session, { argv: ["pwd"], timeoutMs: 10000, maxOutputBytes: 1024 });
      if (result.exitCode !== 0 || result.stdout.trim() !== "/workspace") throw new AppError(502, "WORKSPACE_UNVERIFIED", "The broker did not verify the workspace");
    },
    run: ({ tenantId }, session, command, output, signal) => broker.execStream(tenantId, session, {
      argv: ["bash", "-c", 'exec bash -c "$AVRAXE_CONSOLE_COMMAND"'],
      env: { AVRAXE_CONSOLE_COMMAND: command }, timeoutMs: 45000, maxOutputBytes: 65536,
    }, output, signal),
  };
}

function providerFor(provider: WorkstationProvider | undefined, expected: string) {
  if (!provider || provider.id !== expected) throw new AppError(503, "WORKSTATION_PROVIDER_UNAVAILABLE", "The selected workstation provider is unavailable");
  return provider;
}

async function open(provider: WorkstationProvider, scope: Scope) {
  try {
    const session = await provider.open(scope);
    if (session.tenantId !== scope.tenantId || session.agentId !== scope.agentId || session.workspace !== scope.workspace ||
      session.profile !== scope.profile || session.network !== "none") {
      throw new AppError(502, "WORKSPACE_SCOPE_MISMATCH", "The broker did not confirm the requested scope");
    }
    return session;
  } catch (error) {
    if (error instanceof SandboxError) throw new AppError(error.status >= 400 ? error.status : 503, error.code, "The workstation broker rejected or could not reserve the session");
    throw error;
  }
}

export async function getWorkstation(db: Db, principal: Principal, agentId: string): Promise<Workstation | null> {
  await getAgent(db, principal, agentId);
  return (await db.query<Workstation>(
    "SELECT provider,profile,workspace,verified_at FROM agent_workstations WHERE tenant_id=$1 AND agent_id=$2",
    [principal.tenantId, agentId])).rows[0] ?? null;
}

export async function provisionWorkstation(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>, service?: WorkstationProvider) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  if (!(await getAgent(db, principal, agentId)).enabled) throw conflict("Agent is disabled");
  const profile = body.profile ?? "shell";
  if (profile !== "shell" && profile !== "browser" && profile !== "agents") throw badRequest("Unknown sandbox profile");
  const provider = providerFor(service, text(body.provider ?? "container", "Provider", 30));
  const { tenantId } = principal;
  const workspace = "agent-" + agentId.replaceAll("-", "");
  const session = await open(provider, { tenantId, agentId, workspace, profile });
  try {
    await provider.probe({ tenantId, agentId, workspace, profile }, session.sessionId);
    const result = await db.query<Workstation>(`INSERT INTO agent_workstations (tenant_id,agent_id,provider,profile,workspace,verified_at)
      VALUES ($1,$2,$3,$4,$5,clock_timestamp()) ON CONFLICT (tenant_id,agent_id)
      DO UPDATE SET provider=excluded.provider,profile=excluded.profile,verified_at=excluded.verified_at
      RETURNING provider,profile,workspace,verified_at`, [tenantId, agentId, provider.id, profile, workspace]);
    await emit(db, tenantId, "workstation.verified", agentId, { agentId, provider: provider.id, profile });
    return result.rows[0]!;
  } finally {
    await provider.close(tenantId, session.sessionId).catch(() => {});
  }
}

export async function streamTerminal(db: Db, principal: Principal, agentId: string, commandValue: unknown, res: ServerResponse, service?: WorkstationProvider) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  if (!(await getAgent(db, principal, agentId)).enabled) throw conflict("Agent is disabled");
  const ws = await getWorkstation(db, principal, agentId);
  if (!ws) throw notFound("Provisioned workstation");
  const provider = providerFor(service, ws.provider);
  const command = text(commandValue, "Command", 2000);
  const { tenantId } = principal;
  const scope = { tenantId, agentId, profile: ws.profile, workspace: ws.workspace };
  const guard = await db.connect();
  const lock = `${tenantId}/${agentId}/terminal`;
  const abort = new AbortController();
  const cancel = () => { if (!res.writableEnded) abort.abort(); };
  res.on("close", cancel);
  let held = false;
  let session: SandboxSession | undefined;
  try {
    held = (await guard.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held", [lock])).rows[0]!.held;
    if (!held) throw conflict("A terminal command is already running for this agent");
    session = await open(provider, scope);
    if (res.destroyed) return;
    await emit(guard, tenantId, "workstation.command_started", agentId, { agentId, by: principal.principalId });
    res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const output = (event: Record<string, unknown> | StreamEvent) => {
      if (!res.destroyed) res.write(JSON.stringify(event) + "\n");
    };
    try {
      const outcome = await provider.run(scope, session.sessionId, command, output, abort.signal);
      await emit(guard, tenantId, "workstation.command_finished", agentId, { agentId, exitCode: outcome.exitCode });
    } catch (error) {
      if (!abort.signal.aborted) output({ type: "error", error: "The workstation execution did not complete", code: error instanceof SandboxError ? error.code : "WORKSTATION_FAILED" });
      await emit(guard, tenantId, abort.signal.aborted ? "workstation.command_cancelled" : "workstation.command_failed", agentId, { agentId });
    }
  } finally {
    res.off("close", cancel);
    if (session) await provider.close(tenantId, session.sessionId).catch(() => {});
    const unlocked = !held || await guard.query<{ released: boolean }>(
      "SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released", [lock],
    ).then(({ rows }) => rows[0]?.released === true, () => false);
    guard.release(!unlocked);
    if (res.headersSent && !res.destroyed) res.end();
  }
}
