import { createHash } from "node:crypto";
import { getAgent } from "../agents/agents.ts";
import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { requirePermission, type Principal } from "../identity/principals.ts";
import { optionalText, text } from "../validate.ts";

const STATES = ["active", "blocked", "completed", "abandoned"] as const;
type ThreadStatus = typeof STATES[number];
export const THREAD_KEY_PATTERN = "[a-z0-9][a-z0-9_-]{0,119}";
const THREAD_KEY = new RegExp(`^${THREAD_KEY_PATTERN}$`);
const COLUMNS = "agent_id, thread_key, revision, goal, next_action, status, priority, decision, evidence, recorded_by, recorded_at";

export interface Checkpoint {
  agent_id: string;
  thread_key: string;
  revision: number;
  goal: string;
  next_action: string | null;
  status: ThreadStatus;
  priority: number;
  decision: string | null;
  evidence: string | null;
  recorded_by: string;
  recorded_at: Date;
}

export function threadKey(value: unknown): string {
  if (typeof value !== "string" || !THREAD_KEY.test(value)) throw badRequest("Invalid thread key");
  return value;
}

export async function getCheckpoint(q: Queryable, principal: Principal, agentId: string, key: string): Promise<Checkpoint> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<Checkpoint>(
    `SELECT ${COLUMNS} FROM thread_checkpoints WHERE tenant_id = $1 AND agent_id = $2 AND thread_key = $3
       ORDER BY revision DESC LIMIT 1`,
    [principal.tenantId, agentId, key],
  );
  if (!rows[0]) throw notFound("Thread");
  return rows[0];
}

export async function checkpointHistory(q: Queryable, principal: Principal, agentId: string, key: string): Promise<Checkpoint[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<Checkpoint>(
    `SELECT ${COLUMNS} FROM thread_checkpoints WHERE tenant_id = $1 AND agent_id = $2 AND thread_key = $3
       ORDER BY revision DESC LIMIT 100`,
    [principal.tenantId, agentId, key],
  );
  if (!rows.length) throw notFound("Thread");
  return rows;
}

export async function unfinishedThreads(q: Queryable, principal: Principal, agentId: string): Promise<Checkpoint[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<Checkpoint>(
    `SELECT * FROM (
        SELECT DISTINCT ON (thread_key) ${COLUMNS}
          FROM thread_checkpoints WHERE tenant_id = $1 AND agent_id = $2
          ORDER BY thread_key, revision DESC
      ) latest
      WHERE status IN ('active', 'blocked')
      ORDER BY (status = 'active') DESC, priority DESC, recorded_at DESC, thread_key LIMIT 100`,
    [principal.tenantId, agentId],
  );
  return rows;
}

export async function checkpoint(
  db: Db, principal: Principal, agentId: string, key: string, body: Record<string, unknown>,
): Promise<{ checkpoint: Checkpoint; created: boolean }> {
  requirePermission(principal, "write");
  const { tenantId, principalId } = principal;
  const expected = body.expectedRevision;
  if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0 || expected >= 2_147_483_647) {
    throw badRequest("expectedRevision must be a nonnegative integer");
  }
  const goal = text(body.goal, "goal", 400);
  const nextAction = optionalText(body.nextAction, "nextAction", 600);
  const status = body.status === undefined ? "active" : body.status as ThreadStatus;
  if (!STATES.includes(status)) throw badRequest("Invalid thread status");
  if ((status === "active" || status === "blocked") && !nextAction) throw badRequest("Unfinished threads require nextAction");
  const priority = body.priority === undefined ? 50 : body.priority;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 0 || priority > 100) {
    throw badRequest("priority must be an integer from 0 to 100");
  }
  const decision = optionalText(body.decision, "decision", 600);
  const evidence = optionalText(body.evidence, "evidence", 600);
  if ((decision === null) !== (evidence === null)) throw badRequest("Decision and evidence must be provided together");
  const fingerprint = createHash("sha256").update(JSON.stringify([principalId, goal, nextAction, status, priority, decision, evidence])).digest("hex");

  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["thread", tenantId, agentId, key])]);
    const replay = await tx.query<Checkpoint & { request_hash: string }>(
      `SELECT ${COLUMNS}, request_hash FROM thread_checkpoints
        WHERE tenant_id = $1 AND agent_id = $2 AND thread_key = $3 AND revision = $4`,
      [tenantId, agentId, key, expected + 1],
    );
    const previous = replay.rows[0];
    if (previous?.request_hash === fingerprint) {
      const { request_hash: _fingerprint, ...saved } = previous;
      return { checkpoint: saved, created: false };
    }
    const latest = await tx.query<{ revision: number }>(
      `SELECT revision FROM thread_checkpoints WHERE tenant_id = $1 AND agent_id = $2 AND thread_key = $3
         ORDER BY revision DESC LIMIT 1`,
      [tenantId, agentId, key],
    );
    const currentRevision = latest.rows[0]?.revision ?? 0;
    if (currentRevision !== expected) {
      throw new AppError(409, "THREAD_REVISION_CONFLICT", "The thread revision changed", { currentRevision });
    }
    const { rows } = await tx.query<Checkpoint>(
      `INSERT INTO thread_checkpoints (tenant_id, agent_id, thread_key, revision, goal, next_action, status, priority,
         decision, evidence, request_hash, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING ${COLUMNS}`,
      [tenantId, agentId, key, expected + 1, goal, nextAction, status, priority, decision, evidence, fingerprint, principalId],
    );
    const saved = rows[0]!;
    await emit(tx, tenantId, "thread.checkpointed", agentId, { threadKey: key, revision: saved.revision, by: principalId, status });
    return { checkpoint: saved, created: true };
  });
}
