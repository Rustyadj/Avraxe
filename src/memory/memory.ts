import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { instant, text } from "../validate.ts";

export interface MemoryVersion {
  id: string;
  logical_id: string;
  agent_id: string;
  content: string;
  source: string;
  reason: string;
  valid_from: Date;
  valid_to: Date | null;
  recorded_from: Date;
  recorded_to: Date | null;
  predecessor_id: string | null;
  recorded_by: string | null;
}

export const MEMORY_COLUMNS =
  "id, logical_id, agent_id, content, source, reason, valid_from, valid_to, recorded_from, recorded_to, predecessor_id, recorded_by";

// Recorded time comes from the database clock, truncated to milliseconds so a
// timestamp a client received in JSON addresses exactly the same instant.
const NOW_MS = "date_trunc('milliseconds', clock_timestamp())";

export async function observe(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>): Promise<MemoryVersion> {
  requirePermission(principal, "write");
  const content = text(body.content, "Content");
  const source = text(body.source, "Source", 500);
  const validFrom = instant(body.validFrom, "validFrom");
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    const id = crypto.randomUUID();
    const { rows } = await tx.query<MemoryVersion>(
      `INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason, valid_from, recorded_from, recorded_by)
       SELECT $1, $1, $2, $3, $4, $5, 'Observation', coalesce($6, now_ms), now_ms, $7
         FROM (SELECT ${NOW_MS} AS now_ms) t
       RETURNING ${MEMORY_COLUMNS}`,
      [id, principal.tenantId, agentId, content, source, validFrom, principal.principalId],
    );
    const row = rows[0]!;
    await emit(tx, principal.tenantId, "memory.observed", row.id, { agentId, logicalId: row.logical_id });
    return row;
  });
}

/**
 * Correct the current version `memoryId`, effective from `validFrom` (default:
 * the old version's start). Closes the old version's recorded interval, keeps
 * the still-true prefix as its own version, and inserts the successor — all in
 * one transaction, under a row lock, so concurrent corrections serialize.
 */
export async function correct(
  db: Db,
  principal: Principal,
  agentId: string,
  memoryId: string,
  body: Record<string, unknown>,
): Promise<MemoryVersion> {
  requirePermission(principal, "write");
  const content = text(body.content, "Content");
  const source = text(body.source, "Source", 500);
  const reason = text(body.reason, "Reason", 1000);
  const effective = instant(body.validFrom, "validFrom");
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    const { rows } = await tx.query<MemoryVersion & { stamp: Date }>(
      `SELECT ${MEMORY_COLUMNS}, greatest(${NOW_MS}, recorded_from + interval '1 millisecond') AS stamp
         FROM memory_versions
        WHERE id = $1 AND tenant_id = $2 AND agent_id = $3 AND recorded_to IS NULL
        FOR UPDATE`,
      [memoryId, principal.tenantId, agentId],
    );
    const old = rows[0];
    if (!old) throw notFound("Current memory version");
    const from = effective ?? old.valid_from;
    if (from < old.valid_from || (old.valid_to !== null && from >= old.valid_to)) {
      throw new AppError(422, "OUTSIDE_VALIDITY", "Correction outside current validity interval");
    }
    await tx.query("UPDATE memory_versions SET recorded_to = $1 WHERE id = $2", [old.stamp, old.id]);
    const insert = (content: string, source: string, reason: string, validFrom: Date, validTo: Date | null) =>
      tx.query<MemoryVersion>(
        `INSERT INTO memory_versions (logical_id, tenant_id, agent_id, content, source, reason, valid_from, valid_to, recorded_from, predecessor_id, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${MEMORY_COLUMNS}`,
        [old.logical_id, principal.tenantId, agentId, content, source, reason, validFrom, validTo, old.stamp, old.id, principal.principalId],
      );
    if (from > old.valid_from) await insert(old.content, old.source, old.reason, old.valid_from, from);
    const next = (await insert(content, source, reason, from, old.valid_to)).rows[0]!;
    await emit(tx, principal.tenantId, "memory.corrected", next.id, { agentId, logicalId: old.logical_id, predecessorId: old.id });
    return next;
  });
}

export interface TimePoint {
  validAt: Date | null;
  knownAt: Date | null;
}

/** Visible versions at an independent pair of instants on both clocks (null = now). */
export async function snapshot(q: Queryable, principal: Principal, agentId: string, at: TimePoint): Promise<MemoryVersion[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<MemoryVersion>(
    `SELECT ${MEMORY_COLUMNS} FROM memory_versions, (SELECT coalesce($3, clock_timestamp()) AS v, coalesce($4, clock_timestamp()) AS k) t
      WHERE tenant_id = $1 AND agent_id = $2
        AND valid_from <= t.v AND (valid_to IS NULL OR valid_to > t.v)
        AND recorded_from <= t.k AND (recorded_to IS NULL OR recorded_to > t.k)
      ORDER BY recorded_from DESC, id`,
    [principal.tenantId, agentId, at.validAt, at.knownAt],
  );
  return rows;
}

export const HISTORY_LIMIT = 1000;

export async function history(q: Queryable, principal: Principal, agentId: string): Promise<MemoryVersion[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<MemoryVersion>(
    `SELECT ${MEMORY_COLUMNS} FROM memory_versions WHERE tenant_id = $1 AND agent_id = $2
      ORDER BY recorded_from DESC, id LIMIT ${HISTORY_LIMIT}`,
    [principal.tenantId, agentId],
  );
  return rows;
}

export interface Experience {
  id: string;
  agent_id: string;
  objective: string;
  outcome: string;
  success: boolean;
  evidence: string;
  recorded_by: string | null;
  created_at: Date;
}
const EXPERIENCE_COLUMNS = "id, agent_id, objective, outcome, success, evidence, recorded_by, created_at";

/** Owner-attested experience: an outcome with the evidence a person vouched for. */
export async function recordExperience(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>): Promise<Experience> {
  requirePermission(principal, "write");
  if (typeof body.success !== "boolean") throw new AppError(400, "BAD_REQUEST", "Success must be a boolean");
  const objective = text(body.objective, "Objective");
  const outcome = text(body.outcome, "Outcome");
  const evidence = text(body.evidence, "Owner-attested evidence");
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    const { rows } = await tx.query<Experience>(
      `INSERT INTO experiences (tenant_id, agent_id, objective, outcome, success, evidence, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${EXPERIENCE_COLUMNS}`,
      [principal.tenantId, agentId, objective, outcome, body.success, evidence, principal.principalId],
    );
    const row = rows[0]!;
    await emit(tx, principal.tenantId, "experience.recorded", row.id, { agentId, success: row.success });
    return row;
  });
}

export async function listExperiences(q: Queryable, principal: Principal, agentId: string): Promise<Experience[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<Experience>(
    `SELECT ${EXPERIENCE_COLUMNS} FROM experiences WHERE tenant_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT 500`,
    [principal.tenantId, agentId],
  );
  return rows;
}
