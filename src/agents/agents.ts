import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission, requireTenantWide } from "../identity/principals.ts";
import { object, optionalText, text } from "../validate.ts";

export interface Agent {
  id: string;
  tenant_id: string;
  name: string;
  role: string;
  personality: string;
  runtime: string;
  model: string | null;
  /** Owner-ordered models tried, in order, only when the primary fails technically (never after a refusal). */
  model_fallbacks: string[];
  enabled: boolean;
  communications: { channel: string; voice: string | null; recording: false };
  created_at: Date;
}

const RUNTIMES = new Set(["openai-compatible", "hermes", "codex", "claude"]);
function runtimeName(input: unknown) {
  if (typeof input !== "string" || !RUNTIMES.has(input)) throw badRequest("Unsupported agent runtime");
  return input;
}

function communications(input: unknown) {
  const settings = object(input);
  if (settings.channel !== "text" && settings.channel !== "voice" && settings.channel !== "sms") throw badRequest("Unsupported communication preference");
  if (settings.recording !== undefined && settings.recording !== false) throw badRequest("Recording requires a configured consent workflow");
  return { channel: settings.channel, voice: optionalText(settings.voice, "Voice", 100), recording: false };
}

const COLUMNS = `id, tenant_id, name, role, personality, runtime, model, enabled, created_at, coalesce(to_jsonb(agents)->'communications', '{"channel":"text","recording":false}'::jsonb) AS communications,
  ARRAY(SELECT jsonb_array_elements_text(coalesce(to_jsonb(agents)->'model_fallbacks', '[]'::jsonb))) AS model_fallbacks`;

function fallbackModels(input: unknown, primary: string | null): string[] {
  if (!Array.isArray(input) || input.length > 3) throw badRequest("fallbacks must be a list of at most 3 models");
  const models = input.map((m) => text(m, "Fallback model", 200));
  if (new Set(models).size !== models.length || (primary !== null && models.includes(primary))) {
    throw badRequest("Fallback models must be distinct and differ from the primary model");
  }
  return models;
}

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

/**
 * Checks a model choice against what the runtime can actually serve. For Hermes agents served by the
 * native bridge, the model is the bridge's Hermes target name (e.g. "lisa"), not an LLM: the Hermes
 * agent picks its own LLM. Returns without error when the runtime has no list to check against.
 */
export type ModelCheck = (runtime: string, model: string | null) => Promise<void>;

/** A ModelCheck that only accepts granted bridge Hermes targets. `targets` returns null when unknown (bridge unreachable). */
export function hermesTargetCheck(targets: () => Promise<string[] | null>): ModelCheck {
  return async (runtime, model) => {
    if (runtime !== "hermes") return;
    const granted = await targets();
    if (!granted) return;
    if (model && granted.includes(model)) return;
    throw new AppError(400, "HERMES_TARGET_NOT_GRANTED", granted.length
      ? `Hermes agents connect through the native bridge: set the model to a granted Hermes target (${granted.join(", ")}). The LLM a Hermes agent uses is configured in Hermes itself.`
      : "The native bridge grants no Hermes targets; grant one on the host before using the hermes runtime.",
      { granted });
  };
}

export async function createAgent(db: Db, principal: Principal, body: Record<string, unknown>, check?: ModelCheck): Promise<Agent> {
  requirePermission(principal, "write");
  requireTenantWide(principal);
  const name = text(body.name, "Name", 100);
  const role = text(body.role, "Role", 200);
  const personality = text(body.personality ?? "Resourceful, accurate, independent", "Personality", 2000);
  // Identity is model-independent: the model is a replaceable setting, never part of who the agent is.
  const model = optionalText(body.model, "Model", 200);
  if (body.runtime !== undefined || body.communications !== undefined) requirePermission(principal, "admin");
  const runtime = runtimeName(body.runtime ?? "openai-compatible");
  const messaging = communications(body.communications ?? { channel: "text" });
  if ((runtime === "codex" || runtime === "claude") && !model) throw badRequest("Specify the native runtime model");
  await check?.(runtime, model);
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<Agent>(
      body.communications === undefined
        ? `INSERT INTO agents (tenant_id,name,role,personality,model,runtime) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLUMNS}`
        : `INSERT INTO agents (tenant_id,name,role,personality,model,runtime,communications) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${COLUMNS}`,
      [principal.tenantId,name,role,personality,model,runtime,...(body.communications === undefined ? [] : [messaging])],
    );
    const agent = rows[0]!;
    await emit(tx, principal.tenantId, "agent.created", agent.id, { by: principal.principalId, runtime, model });
    return agent;
  });
}

/** Update the model preference without changing agent identity or queued task bindings. */
export async function changeAgentModel(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>, check?: ModelCheck): Promise<Agent> {
  requirePermission(principal, "admin");
  if (!Object.hasOwn(body, "model") && !Object.hasOwn(body, "fallbacks")) throw badRequest("Specify model or null to use the runtime default");
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<Agent>(
      `SELECT ${COLUMNS} FROM agents WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
      [principal.tenantId, agentId],
    );
    const prior = rows[0];
    if (!prior) throw notFound("Agent");
    const model = !Object.hasOwn(body, "model") ? prior.model : body.model === null ? null : text(body.model, "Model", 200);
    if ((prior.runtime === "codex" || prior.runtime === "claude") && !model) throw badRequest("Specify the native runtime model");
    const fallbacks = Object.hasOwn(body, "fallbacks") ? fallbackModels(body.fallbacks, model) : prior.model_fallbacks.filter((m) => m !== model);
    if (prior.model === model && JSON.stringify(prior.model_fallbacks) === JSON.stringify(fallbacks)) return prior;
    if (model !== prior.model) await check?.(prior.runtime, model);
    const saved = (await tx.query<Agent>(
      `UPDATE agents SET model = $3, model_fallbacks = $4 WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
      [principal.tenantId, agentId, model, fallbacks],
    )).rows[0]!;
    await emit(tx, principal.tenantId, "agent.model_changed", agentId,
      { by: principal.principalId, previousModel: prior.model, model, previousFallbacks: prior.model_fallbacks, fallbacks });
    return saved;
  });
}

/** Keep the agent ID, memory and existing task bindings across a configuration change. */
export async function configureAgent(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>, check?: ModelCheck) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  return withTransaction(db, async (tx) => {
    const prior = (await tx.query<Agent>(`SELECT ${COLUMNS} FROM agents WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [principal.tenantId, agentId])).rows[0];
    if (!prior) throw notFound("Agent");
    const runtime = body.runtime === undefined ? prior.runtime : runtimeName(body.runtime);
    if (runtime !== prior.runtime && body.model === undefined) throw badRequest("Choose a model explicitly for the new runtime");
    const model = body.model === undefined ? prior.model : optionalText(body.model, "Model", 200);
    if ((runtime === "codex" || runtime === "claude") && !model) throw badRequest("Specify the native runtime model");
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw badRequest("enabled must be boolean");
    if (runtime !== prior.runtime || model !== prior.model) await check?.(runtime, model);
    const result = await tx.query<Agent>(`UPDATE agents SET name=$3, role=$4, personality=$5, runtime=$6, model=$7,
      enabled=$8, communications=$9 WHERE tenant_id=$1 AND id=$2 RETURNING ${COLUMNS}`, [
      principal.tenantId, agentId, text(body.name ?? prior.name, "Name", 100), text(body.role ?? prior.role, "Role", 200),
      text(body.personality ?? prior.personality, "Personality", 2000), runtime, model,
      body.enabled ?? prior.enabled, body.communications === undefined ? prior.communications : communications(body.communications),
    ]);
    await emit(tx, principal.tenantId, "agent.configured", agentId, { by: principal.principalId, runtime, model, enabled: result.rows[0]!.enabled });
    return result.rows[0]!;
  });
}
