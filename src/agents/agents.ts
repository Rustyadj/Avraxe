import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission, requireTenantWide } from "../identity/principals.ts";
import { optionalText, text } from "../validate.ts";

export interface Agent {
  id: string;
  tenant_id: string;
  name: string;
  role: string;
  personality: string;
  runtime: string;
  model: string | null;
  enabled: boolean;
  created_at: Date;
}

const COLUMNS = "id, tenant_id, name, role, personality, runtime, model, enabled, created_at";

/** Tenant-scoped lookup. An agent in another tenant is indistinguishable from a missing one. */
export async function getAgent(q: Queryable, principal: Principal, agentId: string): Promise<Agent> {
  requirePermission(principal, "read");
  const { rows } = await q.query<Agent>(`SELECT ${COLUMNS} FROM agents WHERE tenant_id = $1 AND id = $2 AND ($3::uuid IS NULL OR id = $3)`, [
    principal.tenantId,
    agentId,
    principal.agentId ?? null,
  ]);
  if (!rows[0]) throw notFound("Agent");
  return rows[0];
}

export async function listAgents(q: Queryable, principal: Principal): Promise<Agent[]> {
  requirePermission(principal, "read");
  const { rows } = await q.query<Agent>(`SELECT ${COLUMNS} FROM agents WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY created_at, id`, [
    principal.tenantId,
    principal.agentId ?? null,
  ]);
  return rows;
}

export async function createAgent(db: Db, principal: Principal, body: Record<string, unknown>): Promise<Agent> {
  requirePermission(principal, "write");
  requireTenantWide(principal);
  const name = text(body.name, "Name", 100);
  const role = text(body.role, "Role", 200);
  const personality = text(body.personality ?? "Resourceful, accurate, independent", "Personality", 2000);
  // Identity is model-independent: the model is a replaceable setting, never part of who the agent is.
  const model = optionalText(body.model, "Model", 200);
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<Agent>(
      `INSERT INTO agents (tenant_id, name, role, personality, model) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
      [principal.tenantId, name, role, personality, model],
    );
    const agent = rows[0]!;
    await emit(tx, principal.tenantId, "agent.created", agent.id, { by: principal.principalId });
    return agent;
  });
}

/** Update the model preference without changing agent identity or queued task bindings. */
export async function changeAgentModel(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>): Promise<Agent> {
  requirePermission(principal, "admin");
  if (!Object.hasOwn(body, "model")) throw badRequest("Specify model or null to use the runtime default");
  const model = body.model === null ? null : text(body.model, "Model", 200);
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<Agent>(
      `SELECT ${COLUMNS} FROM agents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [principal.tenantId, agentId],
    );
    const prior = rows[0];
    if (!prior) throw notFound("Agent");
    if (prior.model === model) return prior;
    const saved = (await tx.query<Agent>(
      `UPDATE agents SET model = $3 WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [principal.tenantId, agentId, model],
    )).rows[0]!;
    await emit(tx, principal.tenantId, "agent.model_changed", agentId, { by: principal.principalId, previousModel: prior.model, model });
    return saved;
  });
}
