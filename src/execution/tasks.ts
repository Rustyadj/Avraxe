import { createHash } from "node:crypto";
import type { Db, Queryable, Tx } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { getAgent } from "../agents/agents.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission } from "../identity/principals.ts";
import { getCheckpoint, threadKey } from "../intelligence/threads.ts";
import { describeFailure, OperationFailure, type Failure, type OperationRequest } from "../operations/registry.ts";
import type { RuntimeRegistry, RuntimeUsage } from "../runtimes/runtime.ts";
import { text } from "../validate.ts";

export type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "needs_review";
export const TERMINAL: readonly TaskStatus[] = ["succeeded", "failed", "cancelled", "needs_review"];

export type OperationStage = "RECEIVED" | "UNDERSTOOD" | "RESEARCHING" | "PLANNED" | "EXECUTING" | "VERIFYING"
  | "RECOVERING" | "RETRYING" | "REPLANNING" | "BLOCKED" | "AWAITING_AUTHORIZATION" | "VERIFIED_COMPLETE";

export interface Task {
  id: string;
  tenant_id: string;
  agent_id: string;
  kind: "chat" | "operation";
  input: { message: string; threadKey?: string; operation?: OperationRequest; execute?: boolean; fromAgent?: string };
  idempotency_key: string;
  status: TaskStatus;
  at_most_once: boolean;
  attempts: number;
  max_attempts: number;
  run_after: Date;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at: Date | null;
  dispatched_at: Date | null;
  runtime: string;
  requested_model: string | null;
  operation_stage: OperationStage | null;
  operation_policy: number | null;
  verified_evidence_id: string | null;
  actual_model: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  output: { answer: string; injected: string[]; retrieval: string; [extra: string]: unknown } | null;
  error: string | null;
  requested_by: string | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

export const TASK_NOTIFY_CHANNEL = "avraxe_tasks";

/**
 * Queue a chat task. Idempotent per (tenant, key): repeating a request returns
 * the original task instead of running it twice; reusing a key for a
 * different request is a conflict. The model is resolved now, so a missing
 * model fails the request instead of failing later in the background.
 */
export async function enqueueChat(
  db: Db,
  registry: RuntimeRegistry,
  principal: Principal,
  agentId: string,
  body: Record<string, unknown>,
): Promise<{ task: Task; created: boolean }> {
  requirePermission(principal, "write");
  const message = text(body.message, "Message", 4000);
  const thread = body.threadKey === undefined ? undefined : threadKey(body.threadKey);
  // Execution acts with the owner's authority on the server, so only a tenant-wide owner may ask for it;
  // operators and agent principals cannot reach it through delegation.
  if (body.execute !== undefined && typeof body.execute !== "boolean") throw badRequest("execute must be a boolean");
  if (body.execute === true && (principal.role !== "owner" || principal.agentId)) throw forbidden();
  const input = { message, ...(thread ? { threadKey: thread } : {}), ...(body.execute === true ? { execute: true } : {}),
    ...(principal.fromAgent ? { fromAgent: principal.fromAgent } : {}) };
  const key = body.idempotencyKey === undefined ? crypto.randomUUID() : text(body.idempotencyKey, "idempotencyKey", 200);
  // Preserve the legacy tenant-wide key for human clients, while runtime
  // retries are namespaced to their agent across token rotations.
  const scopedKey = principal.agentId ? createHash("sha256").update(JSON.stringify([agentId, key])).digest("hex") : key;
  return withTransaction(db, async (tx) => {
    const agent = await getAgent(tx, principal, agentId);
    if (!agent.enabled) throw conflict("Agent is disabled");
    if (thread) await getCheckpoint(tx, principal, agentId, thread);
    const { runtime, model } = registry.resolve(agent.runtime, agent.model, { tenantId: principal.tenantId, agentId });
    const inserted = await tx.query<Task>(
      `INSERT INTO tasks (tenant_id, agent_id, kind, input, idempotency_key, at_most_once, runtime, requested_model, requested_by)
       VALUES ($1, $2, 'chat', $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING *`,
      [principal.tenantId, agentId, JSON.stringify(input), scopedKey, runtime.atMostOnce, runtime.id, model, principal.principalId],
    );
    if (inserted.rows[0]) {
      const task = inserted.rows[0];
      await emit(tx, principal.tenantId, "task.queued", task.id, { agentId, runtime: runtime.id, requestedModel: model });
      await tx.query("SELECT pg_notify($1, '')", [TASK_NOTIFY_CHANNEL]);
      return { task, created: true };
    }
    const existing = (await tx.query<Task>("SELECT * FROM tasks WHERE tenant_id = $1 AND idempotency_key = $2", [principal.tenantId, scopedKey])).rows[0]!;
    if (existing.kind !== "chat" || existing.agent_id !== agentId || existing.input.message !== message || existing.input.threadKey !== thread
      || Boolean(existing.input.execute) !== (body.execute === true)) {
      throw conflict("idempotencyKey was already used for a different request");
    }
    return { task: existing, created: false };
  });
}

export async function getTask(q: Queryable, principal: Principal, taskId: string): Promise<Task> {
  requirePermission(principal, "read");
  const { rows } = await q.query<Task>("SELECT * FROM tasks WHERE tenant_id = $1 AND id = $2 AND ($3::uuid IS NULL OR agent_id = $3)", [principal.tenantId, taskId, principal.agentId ?? null]);
  if (!rows[0]) throw notFound("Task");
  return rows[0];
}

export async function runtimeFailureHistory(q: Queryable, principal: Principal, taskId: string) {
  await getTask(q, principal, taskId);
  return (await q.query(
    "SELECT attempt, failure, recorded_at FROM task_runtime_failures WHERE tenant_id=$1 AND task_id=$2 ORDER BY attempt",
    [principal.tenantId, taskId],
  )).rows;
}

export async function taskAuthorityActive(q: Queryable, task: Task) {
  return (await q.query(
    `SELECT 1 FROM principals p JOIN agents a ON a.tenant_id=p.tenant_id AND a.id=$3 AND a.enabled
      WHERE p.tenant_id=$1 AND p.id=$2 AND p.enabled AND p.role IN ('owner','operator')
        AND (p.agent_id IS NULL OR p.agent_id=a.id
          -- An agent identity reaching another agent through the gateway: valid while that agent is enabled.
          OR (p.role='operator' AND p.agent_id::text=$4 AND NOT coalesce(($5)::boolean, false)
              AND EXISTS (SELECT 1 FROM agents f WHERE f.tenant_id=p.tenant_id AND f.id=p.agent_id AND f.enabled)))
        AND EXISTS (SELECT 1 FROM api_tokens k WHERE k.principal_id=p.id AND k.revoked_at IS NULL
          AND (k.expires_at IS NULL OR k.expires_at>clock_timestamp()))`,
    [task.tenant_id, task.requested_by, task.agent_id, task.input.fromAgent ?? null, task.input.execute === true],
  )).rowCount === 1;
}

export async function listTasks(q: Queryable, principal: Principal, agentId: string): Promise<Task[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<Task>(
    "SELECT * FROM tasks WHERE tenant_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT 200",
    [principal.tenantId, agentId],
  );
  return rows;
}

/** Only a queued task can be cancelled; a running one may already have acted. */
export async function cancelTask(db: Db, principal: Principal, taskId: string): Promise<Task> {
  requirePermission(principal, "write");
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<Task>(
      `UPDATE tasks SET status = 'cancelled', operation_stage = CASE WHEN kind = 'operation' THEN 'BLOCKED'::operation_stage END, finished_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND id = $2 AND ($3::uuid IS NULL OR agent_id = $3) AND status = 'queued' RETURNING *`,
      [principal.tenantId, taskId, principal.agentId ?? null],
    );
    if (!rows[0]) {
      const task = await getTask(tx, principal, taskId);
      throw new AppError(409, "NOT_CANCELLABLE", `Task is ${task.status}`);
    }
    if (rows[0].kind === "operation") await tx.query(
      "INSERT INTO operation_history (task_id, stage, event, detail) VALUES ($1, 'BLOCKED', 'cancelled', jsonb_build_object('actor', $2::uuid))",
      [taskId, principal.principalId],
    );
    await emit(tx, principal.tenantId, "task.cancelled", taskId, { by: principal.principalId });
    return rows[0];
  });
}

// Worker-side transitions require the live claim token. A stale process
// cannot renew or finish a claim, even if a different process reused its name.

// Evaluate committed restrictions before claiming and again at the dispatch boundary.
const OBJECTIVE_PERMITS_DISPATCH = `NOT EXISTS (
  SELECT 1 FROM objective_steps own
  JOIN agent_objectives o ON o.tenant_id=own.tenant_id AND o.id=own.objective_id AND o.revision=own.revision
  WHERE own.tenant_id=t.tenant_id AND own.task_id=t.id AND (o.stage IN ('BLOCKED','AWAITING_AUTHORIZATION') OR o.deadline<=clock_timestamp()
    OR EXISTS (
      SELECT 1 FROM objective_steps sibling JOIN tasks stopped
        ON stopped.tenant_id=sibling.tenant_id AND stopped.id=sibling.task_id AND stopped.status='failed'
      JOIN operation_history h ON h.task_id=stopped.id AND h.event IN ('blocked','kernel_failed')
      WHERE sibling.tenant_id=own.tenant_id AND sibling.objective_id=own.objective_id
        AND sibling.revision=own.revision AND
        (h.detail->>'cause'='security' OR h.detail->>'code'='PROVIDER_DENIED' OR h.detail->>'classification' IN
          ('binding_provider_restriction','security_restriction','missing_credentials'))
    ))
) AND NOT EXISTS (
  SELECT 1 FROM agent_objectives o WHERE o.tenant_id=t.tenant_id AND o.acceptance_task_id=t.id
    AND (o.stage IN ('BLOCKED','AWAITING_AUTHORIZATION') OR o.deadline<=clock_timestamp())
)`;

export async function requireObjectiveDispatch(q: Queryable, task: Task) {
  const allowed = await q.query(`SELECT 1 FROM tasks t WHERE t.tenant_id=$1 AND t.id=$2 AND ${OBJECTIVE_PERMITS_DISPATCH}`,
    [task.tenant_id, task.id]);
  if (!allowed.rowCount) throw new OperationFailure({
    cause: "security", code: "OBJECTIVE_BOUNDARY", message: "A binding restriction stopped this objective",
  });
}

export async function claimNext(db: Db, workerId: string, leaseMs: number): Promise<Task | null> {
  return withTransaction(db, async (tx) => {
    // Do not spend a worker lease on an operation whose prerequisite cannot finish.
    // Authorization holds stay queued so explicit reauthorization can resume the graph.
    const blocked = await tx.query<{ id: string; tenant_id: string }>(`WITH doomed AS (
      SELECT t.id, t.tenant_id FROM tasks t
      WHERE t.status = 'queued' AND EXISTS (
        SELECT 1 FROM operation_dependencies d JOIN tasks p
          ON p.tenant_id = d.tenant_id AND p.id = d.prerequisite_id
        WHERE d.tenant_id = t.tenant_id AND d.operation_id = t.id AND p.status IN ('failed', 'cancelled')
      )
      FOR UPDATE OF t SKIP LOCKED LIMIT 32
    ), blocked AS (
      UPDATE tasks t SET status = 'failed', operation_stage = 'BLOCKED',
         error = 'A prerequisite operation failed or was cancelled',
         finished_at = clock_timestamp(), updated_at = clock_timestamp()
      FROM doomed WHERE t.id = doomed.id RETURNING t.id, t.tenant_id
    ), history AS (
      INSERT INTO operation_history (task_id, stage, event)
      SELECT id, 'BLOCKED', 'prerequisite_failed' FROM blocked
    )
    SELECT id, tenant_id FROM blocked`);
    for (const task of blocked.rows) await emit(tx, task.tenant_id, "task.failed", task.id, { code: "PREREQUISITE_FAILED" });
    const { rows } = await tx.query<Task>(
      `UPDATE tasks SET status = 'running', lease_owner = $1, lease_token = gen_random_uuid(),
              lease_expires_at = clock_timestamp() + make_interval(secs => $2::double precision / 1000),
              attempts = attempts + 1, dispatched_at = NULL, updated_at = clock_timestamp()
        WHERE id = (SELECT t.id FROM tasks t WHERE t.status = 'queued' AND t.run_after <= clock_timestamp()
                     AND NOT EXISTS (
                       SELECT 1 FROM operation_dependencies d JOIN tasks p
                         ON p.tenant_id = d.tenant_id AND p.id = d.prerequisite_id
                       WHERE d.tenant_id = t.tenant_id AND d.operation_id = t.id
                         AND p.operation_stage IS DISTINCT FROM 'VERIFIED_COMPLETE'
                     )
                     AND ${OBJECTIVE_PERMITS_DISPATCH}
                     ORDER BY t.run_after, t.created_at FOR UPDATE OF t SKIP LOCKED LIMIT 1)
        RETURNING *`,
      [workerId, leaseMs],
    );
    const task = rows[0];
    if (task) await emit(tx, task.tenant_id, "task.started", task.id, { attempt: task.attempts, worker: workerId });
    return task ?? null;
  });
}

const OWNED = "id = $1 AND lease_owner = $2 AND lease_token = $3 AND status = 'running' AND lease_expires_at > clock_timestamp()";

/** Protect a mutation on the same transaction as the current task claim. */
export async function requireOperationDispatch(q: Queryable, task: Task, workerId: string): Promise<void> {
  const result = await q.query(`SELECT 1 FROM tasks WHERE ${OWNED} AND operation_stage = 'EXECUTING' FOR UPDATE`,
    [task.id, workerId, task.lease_token]);
  if (result.rowCount !== 1) throw new LeaseLost();
  await requireObjectiveDispatch(q, task);
}

export async function renewLease(q: Queryable, task: Task, workerId: string, leaseMs: number): Promise<boolean> {
  const result = await q.query(
    `UPDATE tasks SET lease_expires_at = clock_timestamp() + make_interval(secs => $4::double precision / 1000), updated_at = clock_timestamp()
      WHERE ${OWNED}`,
    [task.id, workerId, task.lease_token, leaseMs],
  );
  return result.rowCount === 1;
}

export class LeaseLost extends Error {
  constructor() {
    super("Task lease lost");
    this.name = "LeaseLost";
  }
}

async function owned(tx: Tx, task: Task, workerId: string, sql: string, params: unknown[], undispatched = false): Promise<Task> {
  const { rows } = await tx.query<Task>(`UPDATE tasks SET ${sql}, updated_at = clock_timestamp() WHERE ${OWNED}${undispatched ? " AND dispatched_at IS NULL" : ""} RETURNING *`, [
    task.id,
    workerId,
    task.lease_token,
    ...params,
  ]);
  if (!rows[0]) throw new LeaseLost();
  return rows[0];
}

/** Record what the execution will receive, then mark the point of no return. */
export async function recordContextAndDispatch(
  db: Db,
  task: Task,
  workerId: string,
  context: { memoryId: string; rank: number; injected: boolean }[],
  continuity?: { threadKey: string; revision: number },
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await owned(tx, task, workerId, "dispatched_at = clock_timestamp()", [], true);
    if (continuity) await emit(tx, task.tenant_id, "task.continuity_injected", task.id, { ...continuity, attempt: task.attempts });
    for (const c of context) {
      await tx.query("INSERT INTO task_context (task_id, attempt, memory_id, rank, injected) VALUES ($1, $2, $3, $4, $5)", [
        task.id,
        task.attempts,
        c.memoryId,
        c.rank,
        c.injected,
      ]);
    }
  });
}

/** Lock a task for an atomic operation-state transition under its existing lease. */
export async function withTaskLease<T>(db: Db, task: Task, workerId: string, fn: (tx: Tx, current: Task) => Promise<T>): Promise<T> {
  return withTransaction(db, async (tx) => fn(tx, await owned(tx, task, workerId, "lease_owner = lease_owner", [])));
}

export async function completeTask(db: Db, task: Task, workerId: string, output: NonNullable<Task["output"]>, actualModel: string | null,
  usage: RuntimeUsage | null = null) {
  return withTransaction(db, async (tx) => {
    const done = await owned(
      tx,
      task,
      workerId,
      "status = 'succeeded', output = $4, actual_model = $5, input_tokens = $6, output_tokens = $7, cost_usd = $8, error = NULL, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, finished_at = clock_timestamp()",
      [JSON.stringify(output), actualModel, usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.actualCostUsd ?? usage?.estimatedCostUsd ?? null],
    );
    await emit(tx, task.tenant_id, "task.succeeded", task.id, { attempt: task.attempts, actualModel, usage });
    return done;
  });
}

const RELEASE = "lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL";

/** Back to the queue after `delayMs`, or failed when attempts are exhausted. */
async function recordRuntimeFailure(tx: Tx, task: Task, failure?: Failure) {
  if (task.kind !== "chat" || !failure) return;
  await tx.query("INSERT INTO task_runtime_failures (tenant_id, task_id, attempt, failure) VALUES ($1,$2,$3,$4)",
    [task.tenant_id, task.id, task.attempts, JSON.stringify(describeFailure(failure))]);
}

export async function retryOrFail(db: Db, task: Task, workerId: string, error: string, delayMs: number, failure?: Failure) {
  return withTransaction(db, async (tx) => {
    if (task.attempts >= task.max_attempts) {
      const failed = await owned(tx, task, workerId, `status = 'failed', operation_stage = CASE WHEN kind = 'operation' THEN 'BLOCKED'::operation_stage END, error = $4, ${RELEASE}, finished_at = clock_timestamp()`, [error]);
      await recordRuntimeFailure(tx, failed, failure);
      await emit(tx, task.tenant_id, "task.failed", task.id, { attempt: task.attempts, error });
      return failed;
    }
    const queued = await owned(
      tx,
      task,
      workerId,
      `status = 'queued', error = $4, ${RELEASE}, run_after = clock_timestamp() + make_interval(secs => $5::double precision / 1000)`,
      [error, delayMs],
    );
    await recordRuntimeFailure(tx, queued, failure);
    await emit(tx, task.tenant_id, "task.retrying", task.id, { attempt: task.attempts, error, delayMs });
    return queued;
  });
}

export async function failTask(db: Db, task: Task, workerId: string, error: string, failure?: Failure) {
  return withTransaction(db, async (tx) => {
    const failed = await owned(tx, task, workerId, `status = 'failed', operation_stage = CASE WHEN kind = 'operation' THEN 'BLOCKED'::operation_stage END, error = $4, ${RELEASE}, finished_at = clock_timestamp()`, [error]);
    await recordRuntimeFailure(tx, failed, failure);
    if (failed.kind === "operation") await tx.query(
      "INSERT INTO operation_history (task_id, stage, event, detail) VALUES ($1, 'BLOCKED', 'kernel_failed', $2::jsonb)",
      [task.id, JSON.stringify({ claim: task.attempts, ...failure })],
    );
    await emit(tx, task.tenant_id, "task.failed", task.id, { attempt: task.attempts, error });
    return failed;
  });
}

/** Park a task whose side effects may already have happened. A person decides. */
export async function parkForReview(db: Db, task: Task, workerId: string, error: string, failure?: Failure) {
  return withTransaction(db, async (tx) => {
    const parked = await owned(tx, task, workerId, `status = 'needs_review', operation_stage = CASE WHEN kind = 'operation' THEN 'AWAITING_AUTHORIZATION'::operation_stage END, error = $4, ${RELEASE}, finished_at = clock_timestamp()`, [error]);
    await recordRuntimeFailure(tx, parked, failure);
    await emit(tx, task.tenant_id, "task.needs_review", task.id, { attempt: task.attempts, error });
    return parked;
  });
}

/** Graceful shutdown before the work finished: give the attempt back. */
export async function releaseTask(db: Db, task: Task, workerId: string) {
  return withTransaction(db, async (tx) => {
    const exhausted = task.kind === "operation" && task.attempts >= task.max_attempts;
    const released = await owned(tx, task, workerId, exhausted
      ? `status = 'failed', operation_stage = 'BLOCKED', error = 'Worker restart budget exhausted', ${RELEASE}, finished_at = clock_timestamp()`
      : `status = 'queued', operation_stage = CASE WHEN kind = 'operation' THEN 'RECOVERING'::operation_stage END,
         attempts = CASE WHEN kind = 'operation' THEN attempts ELSE attempts - 1 END, ${RELEASE}, run_after = clock_timestamp()`, []);
    if (released.operation_stage) await tx.query(
      "INSERT INTO operation_history (task_id, stage, event) VALUES ($1, $2, 'worker_interrupted')",
      [task.id, released.operation_stage],
    );
    await tx.query("SELECT pg_notify($1, '')", [TASK_NOTIFY_CHANNEL]);
    return released;
  });
}

/**
 * Recover tasks whose worker vanished (crash, OOM kill, network partition).
 * One atomic statement, safe to run from every worker at once: row locks make
 * each expired task recovered exactly once.
 *
 *  - dispatched on an at-most-once runtime → needs_review (may have acted)
 *  - attempts exhausted                     → failed
 *  - otherwise                              → queued again
 */
export async function recoverExpiredLeases(db: Db): Promise<{ id: string; status: TaskStatus }[]> {
  const { rows } = await db.query<{ id: string; status: TaskStatus }>(
    `WITH expired AS (
       SELECT id FROM tasks WHERE status = 'running' AND lease_expires_at <= clock_timestamp() FOR UPDATE SKIP LOCKED
     ), recovered AS (
       UPDATE tasks t SET
         status = (CASE
           WHEN t.dispatched_at IS NOT NULL AND t.at_most_once THEN 'needs_review'
           WHEN t.attempts >= t.max_attempts THEN 'failed'
           ELSE 'queued' END)::task_status,
         operation_stage = CASE WHEN t.kind = 'operation' THEN (
           CASE WHEN t.attempts >= t.max_attempts THEN 'BLOCKED' ELSE 'RECOVERING' END
         )::operation_stage END,
         error = 'Worker lease expired during attempt ' || t.attempts,
         lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
         finished_at = CASE WHEN (t.dispatched_at IS NOT NULL AND t.at_most_once) OR t.attempts >= t.max_attempts
                            THEN clock_timestamp() END,
         run_after = clock_timestamp(), updated_at = clock_timestamp()
       FROM expired WHERE t.id = expired.id
       RETURNING t.id, t.tenant_id, t.status, t.attempts, t.operation_stage
     ), operation_log AS (
       INSERT INTO operation_history (task_id, stage, event, detail)
       SELECT id, operation_stage, 'lease_expired', jsonb_build_object('claim', attempts)
         FROM recovered WHERE operation_stage IS NOT NULL
     ), events AS (
       INSERT INTO outbox (tenant_id, topic, aggregate_id, payload)
       SELECT tenant_id,
              CASE status WHEN 'queued' THEN 'task.retrying' WHEN 'failed' THEN 'task.failed' ELSE 'task.needs_review' END,
              id, jsonb_build_object('attempt', attempts, 'error', 'lease expired')
         FROM recovered
     )
     SELECT id, status FROM recovered`,
  );
  return rows;
}
