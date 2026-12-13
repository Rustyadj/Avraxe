import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { clip } from "./text.ts";
import type { Trust } from "./store.ts";

/**
 * The event pump turns the transactional outbox into a per-agent, enriched,
 * append-only log (agent_events). Enrichment reads current rows once, at
 * pump time; from then on the agent_events row is the durable fact, so the
 * awareness projection is a deterministic fold that never re-reads mutable
 * tables. The same pass enqueues automatic memory ingestion.
 */

const CONSUMER = "agent-events";

interface OutboxRow { id: string; txid: string; tenant_id: string; topic: string; aggregate_id: string; payload: Record<string, any>; created_at: Date }
interface TaskRow {
  id: string; agent_id: string; kind: string; status: string; input: any; output: any; error: string | null;
  operation_stage: string | null; requested_by: string | null; verified_evidence_id: string | null; role: string | null; bound: boolean;
}

export interface EnrichedEvent { agentId: string; payload: Record<string, unknown> }
export interface IngestRequest {
  agentId: string; sourceKind: string; sourceRef: string; originTrust: Trust; payload: Record<string, unknown>; dedupeKey: string;
  submittedBy: string | null;
}

async function loadTask(q: Queryable, tenantId: string, id: string): Promise<TaskRow | null> {
  const { rows } = await q.query<TaskRow>(
    `SELECT t.id, t.agent_id, t.kind, t.status, t.input, t.output, t.error, t.operation_stage, t.requested_by, t.verified_evidence_id,
            p.role, (p.agent_id IS NOT NULL) AS bound
       FROM tasks t LEFT JOIN principals p ON p.id = t.requested_by
      WHERE t.tenant_id = $1 AND t.id = $2`,
    [tenantId, id],
  );
  return rows[0] ?? null;
}

const trust = (role: string | null, bound: boolean): Trust =>
  bound ? "agent" : role === "owner" ? "owner" : role === "operator" ? "operator" : "agent";

/** Enrich one outbox event; returns the agent events and ingestion requests it implies. */
async function enrich(q: Queryable, e: OutboxRow): Promise<{ events: EnrichedEvent[]; ingest: IngestRequest[] }> {
  const events: EnrichedEvent[] = [];
  const ingest: IngestRequest[] = [];
  const p = e.payload ?? {};
  if (e.topic.startsWith("task.")) {
    const t = await loadTask(q, e.tenant_id, e.aggregate_id);
    if (!t) return { events, ingest };
    const capability = t.input?.operation?.capability ?? null;
    events.push({ agentId: t.agent_id, payload: {
      taskId: t.id, kind: t.kind, capability, objective: clip(String(t.input?.message ?? ""), 300),
      stage: t.operation_stage, code: p.code ?? null, cause: p.cause ?? null, evidenceId: p.evidenceId ?? null,
    } });
    if (e.topic === "task.succeeded" && t.kind === "chat" && t.output?.answer) {
      ingest.push({ agentId: t.agent_id, sourceKind: "conversation", sourceRef: `task:${t.id}`, originTrust: trust(t.role, t.bound),
        payload: { messages: [{ role: "user", content: String(t.input?.message ?? "") }, { role: "assistant", content: String(t.output.answer) }], taskId: t.id },
        dedupeKey: `conversation:task:${t.id}`, submittedBy: t.requested_by });
    }
    if (e.topic === "task.succeeded" && t.kind === "operation" && t.verified_evidence_id) {
      ingest.push({ agentId: t.agent_id, sourceKind: "verified_outcome", sourceRef: `task:${t.id}`, originTrust: "tool",
        payload: { taskId: t.id, capability, objective: String(t.input?.message ?? "") }, dedupeKey: `verified:task:${t.id}`, submittedBy: null });
    }
    if ((e.topic === "task.failed" || e.topic === "task.needs_review") && t.kind === "operation") {
      ingest.push({ agentId: t.agent_id, sourceKind: "failed_attempt", sourceRef: `task:${t.id}`, originTrust: "tool",
        payload: { taskId: t.id, capability, objective: String(t.input?.message ?? ""), cause: p.cause ?? null, code: p.code ?? null,
          error: t.error ? clip(t.error, 500) : null },
        dedupeKey: `failed:task:${t.id}:${e.id}`, submittedBy: null });
    }
    return { events, ingest };
  }
  if (e.topic.startsWith("objective.")) {
    const { rows } = await q.query<{ planner_id: string; goal: string; stage: string; deadline: Date | null; acceptance_task_id: string | null }>(
      "SELECT planner_id, goal, stage, deadline, acceptance_task_id FROM agent_objectives WHERE tenant_id = $1 AND id = $2",
      [e.tenant_id, e.aggregate_id],
    );
    const o = rows[0];
    if (!o) return { events, ingest };
    const stage = e.topic === "objective.verified" ? "VERIFIED_COMPLETE" : e.topic === "objective.blocked" ? String(p.stage ?? "BLOCKED")
      : e.topic === "objective.replanning" ? "REPLANNING" : e.topic === "objective.received" ? "RECEIVED" : o.stage;
    events.push({ agentId: o.planner_id, payload: { objectiveId: e.aggregate_id, goal: clip(o.goal, 300), stage, deadline: o.deadline } });
    if (e.topic === "objective.verified" && o.acceptance_task_id) {
      ingest.push({ agentId: o.planner_id, sourceKind: "objective_completed", sourceRef: `objective:${e.aggregate_id}`, originTrust: "tool",
        payload: { objectiveId: e.aggregate_id, goal: o.goal, taskId: o.acceptance_task_id }, dedupeKey: `objective:${e.aggregate_id}:verified`, submittedBy: null });
    }
    if (e.topic === "objective.blocked") {
      ingest.push({ agentId: o.planner_id, sourceKind: "failed_attempt", sourceRef: `objective:${e.aggregate_id}`, originTrust: "tool",
        payload: { objectiveId: e.aggregate_id, objective: o.goal, code: stage }, dedupeKey: `objective:${e.aggregate_id}:blocked:${e.id}`, submittedBy: null });
    }
    return { events, ingest };
  }
  if (e.topic === "thread.checkpointed") {
    const { rows } = await q.query(
      `SELECT goal, next_action, status, priority, decision, evidence FROM thread_checkpoints
        WHERE tenant_id = $1 AND agent_id = $2 AND thread_key = $3 AND revision = $4`,
      [e.tenant_id, e.aggregate_id, p.threadKey, p.revision],
    );
    if (rows[0]) events.push({ agentId: e.aggregate_id, payload: { threadKey: p.threadKey, revision: p.revision, ...rows[0] } });
    return { events, ingest };
  }
  if (e.topic.startsWith("memory.") && typeof p.agentId === "string") {
    const { rows } = await q.query<{ logical_id: string; content: string; kind: string; epistemic: string; origin_trust: string; erased_at: Date | null;
      relation_subject: string | null; relation_predicate: string | null; relation_object: string | null; predecessor_id: string | null; recorded_by: string | null }>(
      `SELECT logical_id, content, kind, epistemic, origin_trust, erased_at, relation_subject, relation_predicate, relation_object, predecessor_id, recorded_by
         FROM memory_versions WHERE tenant_id = $1 AND id = $2`,
      [e.tenant_id, e.aggregate_id],
    );
    const m = rows[0];
    const payload: Record<string, unknown> = { memoryId: e.aggregate_id, logicalId: p.logicalId ?? m?.logical_id ?? null };
    if (m && !m.erased_at) {
      Object.assign(payload, { kind: m.kind, epistemic: m.epistemic, content: clip(m.content, 300), verified: m.epistemic === "verified_fact" });
      if (m.relation_subject) payload.relation = [m.relation_subject, m.relation_predicate, m.relation_object];
    }
    for (const key of ["reason", "status", "contradictionId", "otherMemoryId"]) if (p[key] !== undefined) payload[key] = p[key];
    events.push({ agentId: p.agentId, payload });
    if (e.topic === "memory.corrected" && m && m.predecessor_id && !m.erased_at) {
      const role = m.recorded_by ? (await q.query<{ role: string; bound: boolean }>(
        "SELECT role, (p.agent_id IS NOT NULL) AS bound FROM principals p WHERE id = $1", [m.recorded_by])).rows[0] : undefined;
      ingest.push({ agentId: p.agentId, sourceKind: "user_correction", sourceRef: `memory:${e.aggregate_id}`, originTrust: trust(role?.role ?? null, role?.bound ?? true),
        payload: { memoryId: e.aggregate_id, predecessorId: m.predecessor_id }, dedupeKey: `correction:${e.aggregate_id}`, submittedBy: m.recorded_by });
    }
    return { events, ingest };
  }
  if (e.topic === "experience.recorded" && typeof p.agentId === "string") {
    events.push({ agentId: p.agentId, payload: { experienceId: e.aggregate_id, success: p.success ?? null } });
    ingest.push({ agentId: p.agentId, sourceKind: "experience", sourceRef: `experience:${e.aggregate_id}`, originTrust: p.ownerAttested ? "owner" : "agent",
      payload: { experienceId: e.aggregate_id }, dedupeKey: `experience:${e.aggregate_id}`, submittedBy: typeof p.by === "string" ? p.by : null });
    return { events, ingest };
  }
  if ((e.topic === "agent.model_changed" || e.topic === "agent.configured") || e.topic === "agent.created") {
    const { rows } = await q.query<{ runtime: string; model: string | null }>("SELECT runtime, model FROM agents WHERE tenant_id = $1 AND id = $2", [e.tenant_id, e.aggregate_id]);
    if (rows[0]) events.push({ agentId: e.aggregate_id, payload: { runtime: rows[0].runtime, model: p.model ?? rows[0].model } });
    return { events, ingest };
  }
  if (e.topic.startsWith("cognition.") && typeof p.agentId === "string") {
    events.push({ agentId: p.agentId, payload: { ...p } });
  }
  return { events, ingest };
}

export async function enqueueIngestion(q: Queryable, tenantId: string, r: IngestRequest): Promise<{ id: string; created: boolean }> {
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO memory_ingestion (tenant_id, agent_id, source_kind, source_ref, origin_trust, payload, dedupe_key, submitted_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING RETURNING id`,
    [tenantId, r.agentId, r.sourceKind, r.sourceRef.slice(0, 300), r.originTrust, JSON.stringify(r.payload), r.dedupeKey.slice(0, 300), r.submittedBy],
  );
  if (rows[0]) return { id: rows[0].id, created: true };
  const existing = await q.query<{ id: string }>("SELECT id FROM memory_ingestion WHERE tenant_id = $1 AND dedupe_key = $2", [tenantId, r.dedupeKey.slice(0, 300)]);
  return { id: existing.rows[0]!.id, created: false };
}

/**
 * Pump up to `limit` outbox events. The cursor and every derived row commit in
 * one transaction, so a crash re-reads the same batch and the unique keys make
 * the replay a no-op. Returns the number of outbox events consumed.
 */
export async function pumpEvents(db: Db, limit = 200): Promise<number> {
  return withTransaction(db, async (tx) => {
    // One pumper at a time; a concurrent caller skips rather than waits.
    const locked = (await tx.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended('avraxe:agent-events-pump', 0)) AS ok")).rows[0]!.ok;
    if (!locked) return 0;
    const cursor = (await tx.query<{ txid: string; event_id: string }>(
      "SELECT txid::text, event_id::text FROM cognitive_cursors WHERE consumer = $1", [CONSUMER])).rows[0] ?? { txid: "0", event_id: "0" };
    const { rows } = await tx.query<OutboxRow>(
      `SELECT id::text, txid::text, tenant_id, topic, aggregate_id, payload, created_at FROM outbox
        WHERE (txid, id) > ($1::text::xid8, $2::bigint) AND txid < pg_snapshot_xmin(pg_current_snapshot())
        ORDER BY txid, id LIMIT $3`,
      [cursor.txid, cursor.event_id, limit],
    );
    for (const e of rows) {
      const { events, ingest } = await enrich(tx, e);
      for (const ev of events) {
        await tx.query(
          `INSERT INTO agent_events (tenant_id, agent_id, topic, source_cursor, aggregate_id, payload, occurred_at)
           SELECT $1, $2, $3, $4, $5, $6, $7 WHERE EXISTS (SELECT 1 FROM agents WHERE tenant_id = $1 AND id = $2)
           ON CONFLICT DO NOTHING`,
          [e.tenant_id, ev.agentId, e.topic, `${e.txid}:${e.id}`, e.aggregate_id, JSON.stringify(ev.payload), e.created_at],
        );
      }
      for (const r of ingest) await enqueueIngestion(tx, e.tenant_id, r);
    }
    const last = rows.at(-1);
    if (last) {
      await tx.query(
        `INSERT INTO cognitive_cursors (consumer, txid, event_id) VALUES ($1, $2::text::xid8, $3)
         ON CONFLICT (consumer) DO UPDATE SET txid = excluded.txid, event_id = excluded.event_id, updated_at = clock_timestamp()`,
        [CONSUMER, last.txid, last.id],
      );
    }
    return rows.length;
  });
}
