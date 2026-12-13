import type { Db, Queryable } from "../db/pool.ts";
import type { Principal } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { pumpEvents } from "./events.ts";

/**
 * Persistent awareness: a continuously maintained projection of an agent's
 * working situation, derived only from its durable event log (agent_events).
 * `reduce` is pure, so the projection survives process crashes, restarts,
 * context resets, provider changes and runtime handoffs, and can always be
 * reconstructed bit-for-bit by replaying the log. It is a state record, not a
 * claim of consciousness.
 */

export interface AwarenessState {
  goals: { threadKey: string; goal: string; priority: number; status: string; nextAction: string | null }[];
  objectives: { id: string; goal: string; stage: string; deadline: string | null }[];
  commitments: { memoryId: string; content: string }[];
  decisions: { threadKey: string; decision: string; evidence: string; revision: number }[];
  pendingActions: { source: string; ref: string; action: string }[];
  blockers: { source: string; ref: string; detail: string }[];
  openQuestions: { ref: string; detail: string }[];
  recentVerified: { memoryId: string; content: string }[];
  environment: { runtime: string | null; model: string | null };
  relationships: Record<string, string>;
  workspace: { lastTaskId: string | null; lastCapability: string | null; lastEvidenceId: string | null; activeTasks: string[] };
  counters: { events: number; memoriesObserved: number; failures: number; verifications: number };
}

export const emptyAwareness = (): AwarenessState => ({
  goals: [], objectives: [], commitments: [], decisions: [], pendingActions: [], blockers: [], openQuestions: [], recentVerified: [],
  environment: { runtime: null, model: null }, relationships: {},
  workspace: { lastTaskId: null, lastCapability: null, lastEvidenceId: null, activeTasks: [] },
  counters: { events: 0, memoriesObserved: 0, failures: 0, verifications: 0 },
});

export interface AgentEvent { id: string; topic: string; aggregate_id: string; payload: Record<string, any>; occurred_at: Date }

const cap = <T>(list: T[], n: number) => list.slice(-n);
const without = <T>(list: T[], pred: (x: T) => boolean) => list.filter((x) => !pred(x));
const TERMINAL_STAGES = new Set(["VERIFIED_COMPLETE", "BLOCKED", "AWAITING_AUTHORIZATION"]);

/** Pure fold step. Never reads anything except the state and the event. */
export function reduce(prev: AwarenessState, e: AgentEvent): AwarenessState {
  const s: AwarenessState = structuredClone(prev);
  const p = e.payload ?? {};
  s.counters.events++;
  switch (e.topic) {
    case "thread.checkpointed": {
      const key = String(p.threadKey);
      s.goals = without(s.goals, (g) => g.threadKey === key);
      s.pendingActions = without(s.pendingActions, (a) => a.source === "thread" && a.ref === key);
      s.blockers = without(s.blockers, (b) => b.source === "thread" && b.ref === key);
      if (p.status === "active" || p.status === "blocked") {
        s.goals.push({ threadKey: key, goal: String(p.goal), priority: Number(p.priority ?? 0), status: String(p.status), nextAction: p.next_action ?? null });
        s.goals.sort((a, b) => b.priority - a.priority || a.threadKey.localeCompare(b.threadKey));
        if (p.next_action) s.pendingActions.push({ source: "thread", ref: key, action: String(p.next_action) });
        if (p.status === "blocked") s.blockers.push({ source: "thread", ref: key, detail: String(p.next_action ?? "blocked") });
      }
      if (p.decision) s.decisions = cap([...s.decisions, { threadKey: key, decision: String(p.decision), evidence: String(p.evidence ?? ""), revision: Number(p.revision) }], 20);
      s.goals = cap(s.goals, 50);
      break;
    }
    case "objective.received": case "objective.replanning": case "objective.blocked": case "objective.verified": case "objective.deadline_approaching": {
      const id = String(p.objectiveId ?? e.aggregate_id);
      s.objectives = without(s.objectives, (o) => o.id === id);
      s.blockers = without(s.blockers, (b) => b.source === "objective" && b.ref === id);
      const stage = String(p.stage ?? "RECEIVED");
      if (!TERMINAL_STAGES.has(stage)) s.objectives.push({ id, goal: String(p.goal ?? ""), stage, deadline: p.deadline ? String(p.deadline) : null });
      if (stage === "BLOCKED" || stage === "AWAITING_AUTHORIZATION") s.blockers.push({ source: "objective", ref: id, detail: `${stage}: ${p.goal ?? ""}` });
      if (stage === "VERIFIED_COMPLETE") s.counters.verifications++;
      if (e.topic === "objective.deadline_approaching") s.pendingActions.push({ source: "deadline", ref: id, action: `Deadline approaching: ${p.goal ?? id}` });
      s.objectives = cap(s.objectives, 50);
      break;
    }
    case "task.queued": case "task.started": case "task.retrying": {
      const id = String(p.taskId ?? e.aggregate_id);
      if (!s.workspace.activeTasks.includes(id)) s.workspace.activeTasks = cap([...s.workspace.activeTasks, id], 50);
      s.workspace.lastTaskId = id;
      if (p.capability) s.workspace.lastCapability = String(p.capability);
      s.pendingActions = without(s.pendingActions, (a) => a.source === "task" && a.ref === id);
      s.pendingActions.push({ source: "task", ref: id, action: String(p.objective || p.capability || p.kind || "task") });
      break;
    }
    case "task.succeeded": case "task.failed": case "task.needs_review": case "task.cancelled": {
      const id = String(p.taskId ?? e.aggregate_id);
      s.workspace.activeTasks = without(s.workspace.activeTasks, (t) => t === id);
      s.pendingActions = without(s.pendingActions, (a) => a.source === "task" && a.ref === id);
      s.blockers = without(s.blockers, (b) => b.source === "task" && b.ref === id);
      if (e.topic === "task.succeeded" && p.evidenceId) { s.workspace.lastEvidenceId = String(p.evidenceId); s.counters.verifications++; }
      if (e.topic === "task.failed") s.counters.failures++;
      if (e.topic === "task.needs_review" || (e.topic === "task.failed" && p.kind === "operation")) {
        s.blockers.push({ source: "task", ref: id, detail: `${p.capability ?? p.kind ?? "task"}: ${p.code ?? p.cause ?? e.topic}` });
      }
      s.blockers = cap(s.blockers, 30);
      break;
    }
    case "memory.observed": case "memory.corrected": {
      if (p.erased) break;
      s.counters.memoriesObserved++;
      const id = String(p.memoryId ?? e.aggregate_id);
      if (p.verified && p.content) s.recentVerified = cap([...s.recentVerified, { memoryId: id, content: String(p.content) }], 10);
      if (p.epistemic === "instruction" && p.content) s.commitments = cap([...without(s.commitments, (c) => c.memoryId === id), { memoryId: id, content: String(p.content) }], 30);
      if (Array.isArray(p.relation) && p.relation.length === 3) s.relationships[`${p.relation[0]} ${p.relation[1]}`] = String(p.relation[2]);
      break;
    }
    case "memory.erased": case "memory.archived": {
      const logical = p.logicalId ? String(p.logicalId) : null;
      const id = String(p.memoryId ?? e.aggregate_id);
      const drop = (m: { memoryId: string }) => m.memoryId === id;
      s.recentVerified = without(s.recentVerified, drop);
      s.commitments = without(s.commitments, drop);
      if (logical) s.openQuestions = without(s.openQuestions, (q) => q.ref === logical);
      break;
    }
    case "memory.contradiction_detected": {
      if (p.erased) break;
      s.openQuestions = cap([...s.openQuestions, { ref: String(p.logicalId ?? p.memoryId), detail: `Contradiction ${p.contradictionId}: memory ${p.memoryId} vs ${p.otherMemoryId}` }], 30);
      break;
    }
    case "agent.created": case "agent.model_changed": case "agent.configured":
      s.environment = { runtime: p.runtime ?? s.environment.runtime, model: p.model ?? null };
      break;
    case "experience.recorded":
      if (p.success === false) s.counters.failures++;
      break;
  }
  return s;
}

const BATCH = 500;

/** Key-order-independent serialization (jsonb does not preserve key order). */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

async function events(q: Queryable, tenantId: string, agentId: string, after: string): Promise<AgentEvent[]> {
  const { rows } = await q.query<AgentEvent>(
    `SELECT id::text, topic, aggregate_id, payload, occurred_at FROM agent_events WHERE tenant_id = $1 AND agent_id = $2 AND id > $3 ORDER BY id LIMIT ${BATCH}`,
    [tenantId, agentId, after],
  );
  return rows;
}

/** Full deterministic replay from the beginning of the log; does not write. */
export async function reconstruct(q: Queryable, tenantId: string, agentId: string) {
  let state = emptyAwareness();
  let last = "0";
  for (;;) {
    const batch = await events(q, tenantId, agentId, last);
    for (const e of batch) state = reduce(state, e);
    if (batch.length < BATCH) { last = batch.at(-1)?.id ?? last; break; }
    last = batch.at(-1)!.id;
  }
  return { state, lastEventId: last };
}

/** Incrementally fold new events into the stored projection. Returns events applied. */
export async function updateAwareness(db: Db, tenantId: string, agentId: string): Promise<number> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`awareness:${tenantId}:${agentId}`]);
    const stored = (await client.query<{ state: AwarenessState; last_event_id: string; revision: string }>(
      "SELECT state, last_event_id::text, revision::text FROM agent_awareness WHERE tenant_id = $1 AND agent_id = $2", [tenantId, agentId])).rows[0];
    let state = stored?.state ?? emptyAwareness();
    let last = stored?.last_event_id ?? "0";
    let applied = 0;
    for (;;) {
      const batch = await events(client, tenantId, agentId, last);
      for (const e of batch) state = reduce(state, e);
      applied += batch.length;
      if (batch.length) last = batch.at(-1)!.id;
      if (batch.length < BATCH) break;
    }
    if (applied || !stored) {
      await client.query(
        `INSERT INTO agent_awareness (tenant_id, agent_id, state, last_event_id, revision, rebuilt_at)
         VALUES ($1, $2, $3, $4, 1, CASE WHEN $5 THEN clock_timestamp() END)
         ON CONFLICT (tenant_id, agent_id) DO UPDATE SET state = excluded.state, last_event_id = excluded.last_event_id,
           revision = agent_awareness.revision + 1, updated_at = clock_timestamp()`,
        [tenantId, agentId, JSON.stringify(state), last, !stored],
      );
    }
    await client.query("COMMIT");
    return applied;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Agents whose log has advanced past their projection. */
export async function staleAgents(q: Queryable, limit = 50) {
  const { rows } = await q.query<{ tenant_id: string; agent_id: string }>(
    `SELECT e.tenant_id, e.agent_id FROM (SELECT tenant_id, agent_id, max(id) AS head FROM agent_events GROUP BY tenant_id, agent_id) e
       LEFT JOIN agent_awareness a ON a.tenant_id = e.tenant_id AND a.agent_id = e.agent_id
      WHERE a.agent_id IS NULL OR a.last_event_id < e.head LIMIT $1`, [limit]);
  return rows;
}

export async function getAwareness(db: Db, principal: Principal, agentId: string, options: { verify?: boolean } = {}) {
  await getAgent(db, principal, agentId);
  await pumpEvents(db).catch(() => 0);
  await updateAwareness(db, principal.tenantId, agentId);
  const { rows } = await db.query<{ state: AwarenessState; last_event_id: string; revision: string; updated_at: Date; rebuilt_at: Date | null }>(
    "SELECT state, last_event_id::text, revision::text, updated_at, rebuilt_at FROM agent_awareness WHERE tenant_id = $1 AND agent_id = $2",
    [principal.tenantId, agentId],
  );
  const stored = rows[0]!;
  const result: Record<string, unknown> = { agentId, ...stored };
  if (options.verify) {
    const replay = await reconstruct(db, principal.tenantId, agentId);
    result.reconstruction = { lastEventId: replay.lastEventId, matches: canonical(replay.state) === canonical(stored.state) };
  }
  return result;
}

/** Discard the stored projection and rebuild it from the log. */
export async function rebuildAwareness(db: Db, principal: Principal, agentId: string) {
  await getAgent(db, principal, agentId);
  await db.query("DELETE FROM agent_awareness WHERE tenant_id = $1 AND agent_id = $2", [principal.tenantId, agentId]);
  await updateAwareness(db, principal.tenantId, agentId);
  return getAwareness(db, principal, agentId, { verify: true });
}
