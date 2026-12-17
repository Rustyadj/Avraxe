import type { Queryable } from "../db/pool.ts";
import { badRequest } from "../errors.ts";

export type Topic =
  | "agent.created"
  | "agent.model_changed"
  | "memory.observed"
  | "memory.corroborated"
  | "memory.corrected"
  | "experience.recorded"
  | "thread.checkpointed"
  | "task.continuity_injected"
  | "task.queued"
  | "task.started"
  | "task.succeeded"
  | "task.retrying"
  | "task.model_fallback"
  | "task.recovery_round"
  | "task.execution_escalated"
  | "security.engagement_created"
  | "security.engagement_closed"
  | "security.engagement_revoked"
  | "security.finding_reported"
  | "security.finding_verified"
  | "task.failed"
  | "task.needs_review"
  | "task.cancelled"
  | "objective.received"
  | "objective.replanning"
  | "objective.blocked"
  | "objective.deadline_approaching"
  | "objective.verified"
  | "memory.archived"
  | "memory.restored"
  | "memory.erased"
  | "memory.contradiction_detected"
  | "procedure.proposed"
  | "procedure.approved"
  | "cognition.dreamed"
  | "cognition.decayed"
  | "agent.configured"
  | "workstation.verified"
  | "workstation.command_started"
  | "workstation.command_finished"
  | "workstation.command_cancelled"
  | "workstation.command_failed"
  | "knowledge.revision_recorded"
  | "knowledge.revision_imported";

/** Append an event. Call with the transaction that made the change it describes. */
export async function emit(q: Queryable, tenantId: string, topic: Topic, aggregateId: string, payload: Record<string, unknown> = {}) {
  await q.query("INSERT INTO outbox (tenant_id, topic, aggregate_id, payload) VALUES ($1, $2, $3, $4)", [
    tenantId,
    topic,
    aggregateId,
    JSON.stringify(payload),
  ]);
}

export interface OutboxEvent {
  cursor: string;
  topic: Topic;
  aggregate_id: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

const CURSOR = /^(\d{1,20}):(\d{1,20})$/;

/**
 * Cursor read for consumers, tenant-scoped. Rows are ordered by (txid, id) and
 * only rows written by transactions older than the oldest in-flight one are
 * returned. That set can no longer grow below the cursor, so a transaction that
 * commits late is never skipped (ordering by a sequence alone would skip it).
 * The cursor is opaque to clients: pass back the last event's `cursor`, or "0:0".
 */
export async function readEvents(q: Queryable, tenantId: string, after: string, limit = 100): Promise<OutboxEvent[]> {
  const match = CURSOR.exec(after);
  if (!match) throw badRequest("Invalid cursor");
  const { rows } = await q.query<OutboxEvent>(
    `SELECT txid::text || ':' || id::text AS cursor, topic, aggregate_id, payload, created_at FROM outbox
      WHERE tenant_id = $1
        AND (txid, id) > ($2::text::xid8, $3::bigint)
        AND txid < pg_snapshot_xmin(pg_current_snapshot())
      ORDER BY txid, id LIMIT $4`,
    [tenantId, match[1], match[2], Math.min(Math.max(limit, 1), 500)],
  );
  return rows;
}

/**
 * The most recent events, oldest first, under the same commit-order bound as
 * readEvents. A consumer that wants to follow from now passes the last
 * event's cursor to readEvents: every transaction still in flight here has a
 * txid at or above the bound, so it sorts after that cursor when it commits.
 */
export async function latestEvents(q: Queryable, tenantId: string, limit = 50): Promise<OutboxEvent[]> {
  const { rows } = await q.query<OutboxEvent>(
    `SELECT cursor, topic, aggregate_id, payload, created_at FROM (
       SELECT txid::text || ':' || id::text AS cursor, topic, aggregate_id, payload, created_at, txid, id FROM outbox
        WHERE tenant_id = $1 AND txid < pg_snapshot_xmin(pg_current_snapshot())
        ORDER BY txid DESC, id DESC LIMIT $2
     ) recent ORDER BY txid, id`,
    [tenantId, Math.min(Math.max(limit, 1), 500)],
  );
  return rows;
}
