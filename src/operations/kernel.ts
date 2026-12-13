import { createHash } from "node:crypto";
import { getAgent } from "../agents/agents.ts";
import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, conflict, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { getTask, requireObjectiveDispatch, requireOperationDispatch, TASK_NOTIFY_CHANNEL, taskAuthorityActive, withTaskLease, type OperationStage, type Task } from "../execution/tasks.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { observe } from "../memory/memory.ts";
import { getCheckpoint, threadKey } from "../intelligence/threads.ts";
import { instant, object, text, uuid } from "../validate.ts";
import { classifyFailure, describeFailure, OperationFailure, type CapabilityRegistry, type Failure, type OperationContext } from "./registry.ts";

type Policy = { research_minimum: number; attempt_minimum: number; approach_limit: number };
type Steps = { id: string; stage: OperationStage; event: string; approach: string | null; detail: Record<string, unknown>; recorded_at: Date };
type Evidence = { approach: string; verifier: string; facts: Record<string, unknown>; observed_at: Date };

const TRANSITIONS: Partial<Record<OperationStage, readonly OperationStage[]>> = {
  RECEIVED: ["UNDERSTOOD", "AWAITING_AUTHORIZATION", "BLOCKED"],
  UNDERSTOOD: ["RESEARCHING", "AWAITING_AUTHORIZATION", "BLOCKED"],
  RESEARCHING: ["RESEARCHING", "PLANNED", "AWAITING_AUTHORIZATION", "BLOCKED"],
  PLANNED: ["EXECUTING", "REPLANNING", "RECOVERING", "AWAITING_AUTHORIZATION", "BLOCKED"],
  EXECUTING: ["VERIFYING", "RECOVERING", "AWAITING_AUTHORIZATION", "BLOCKED"],
  VERIFYING: ["VERIFIED_COMPLETE", "RECOVERING", "AWAITING_AUTHORIZATION", "BLOCKED"],
  RECOVERING: ["RECOVERING", "RESEARCHING", "REPLANNING", "AWAITING_AUTHORIZATION", "BLOCKED"],
  REPLANNING: ["RETRYING", "AWAITING_AUTHORIZATION", "BLOCKED"],
  RETRYING: ["EXECUTING", "AWAITING_AUTHORIZATION", "BLOCKED"],
};

async function append(q: Queryable, taskId: string, stage: OperationStage, event: string, detail: Record<string, unknown> = {}, approach: string | null = null) {
  await q.query("INSERT INTO operation_history (task_id, stage, event, approach, detail) VALUES ($1, $2, $3, $4, $5)",
    [taskId, stage, event, approach, JSON.stringify(detail)]);
}

export function prepareOperation(registry: CapabilityRegistry, body: Record<string, unknown>) {
  if (body.mode !== "take_the_wheel") throw badRequest('Operation mode must be "take_the_wheel"');
  const message = text(body.objective, "objective");
  const capabilityId = text(body.capability, "capability", 100);
  const capability = registry.get(capabilityId);
  if (!capability) throw new AppError(404, "CAPABILITY_MISSING", "Capability not found");
  const parameters = capability.validate(object(body.parameters ?? {}));
  const thread = body.threadKey === undefined ? null : threadKey(body.threadKey);
  const rawDependencies = body.dependsOn ?? [];
  if (!Array.isArray(rawDependencies) || rawDependencies.length > 32) throw badRequest("dependsOn must contain at most 32 operation IDs");
  const dependsOn = [...new Set(rawDependencies.map((value: unknown) => uuid(value, "prerequisite operation ID")))].sort();
  const runAt = instant(body.runAt, "runAt");
  const key = body.idempotencyKey === undefined ? crypto.randomUUID() : text(body.idempotencyKey, "idempotencyKey", 200);
  const input = { message, operation: { capability: capabilityId, mode: "take_the_wheel", parameters },
    runAt: runAt?.toISOString() ?? null, ...(thread ? { threadKey: thread } : {}),
    ...(dependsOn.length ? { dependsOn } : {}) };
  return { input, capability, parameters, thread, runAt, key, dependsOn };
}

export const operationKey = (prefix: string, values: string[]) =>
  prefix + ":" + createHash("sha256").update(JSON.stringify(values)).digest("hex");

export async function enqueueOperation(
  db: Db, registry: CapabilityRegistry, principal: Principal, agentId: string, body: Record<string, unknown>,
): Promise<{ task: Task; created: boolean }> {
  requirePermission(principal, "write");
  const prepared = prepareOperation(registry, body);
  const idempotencyKey = operationKey("operation", [principal.principalId, agentId, prepared.key]);
  return withTransaction(db, (tx) => persistOperation(tx, principal, agentId, prepared, idempotencyKey));
}

export async function assignOperation(db: Db, registry: CapabilityRegistry, principal: Principal, body: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  if (body.threadKey !== undefined) throw badRequest("Thread operations must be assigned to their existing agent");
  text(body.idempotencyKey, "idempotencyKey", 200);
  const prepared = prepareOperation(registry, body);
  const { capability, input, parameters } = prepared;
  const key = operationKey("assignment", [principal.principalId, prepared.key]);
  return withTransaction(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    const original = (await tx.query<Task & { matches: boolean }>(
      "SELECT *, input = $3::jsonb AS matches FROM tasks WHERE tenant_id = $1 AND idempotency_key = $2",
      [principal.tenantId, key, JSON.stringify(input)],
    )).rows[0];
    if (original) {
      if (!original.matches) throw conflict("idempotencyKey was already used for a different assignment");
      const { matches: _matches, ...task } = original;
      return { task, created: false };
    }
    const chosen = await chooseOperationAgent(tx, principal, capability, parameters);
    if (!chosen) throw conflict("No enabled agent has a grant for the requested capability");
    const assigned = await persistOperation(tx, principal, chosen.id, prepared, key);
    await append(tx, assigned.task.id, "RECEIVED", "agent_assigned", { capability: capability.id, agentId: chosen.id });
    return assigned;
  });
}

export async function chooseOperationAgent(q: Queryable, principal: Principal,
  capability: ReturnType<typeof prepareOperation>["capability"], parameters: Record<string, unknown>, eligibleIds: string[] | null = null) {
  const { rows } = await q.query<{ id: string }>(
    `SELECT a.id FROM agents a
      LEFT JOIN LATERAL (
        SELECT count(*) FILTER (WHERE status IN ('running','queued')) AS active,
               count(*) FILTER (WHERE operation_stage = 'VERIFIED_COMPLETE') AS verified,
               count(*) FILTER (WHERE status = 'failed') AS failed
          FROM tasks
         WHERE tenant_id = a.tenant_id AND agent_id = a.id AND kind = 'operation'
           AND input#>>'{operation,capability}' = $2
           AND (finished_at IS NULL OR finished_at > statement_timestamp() - interval '30 days')
      ) metrics ON true
      WHERE a.tenant_id = $1 AND a.enabled AND ($3::uuid[] IS NULL OR a.id = ANY($3))
      ORDER BY metrics.active, (metrics.verified + 1.0) / (metrics.verified + metrics.failed + 2) DESC, a.id`,
    [principal.tenantId, capability.id, eligibleIds],
  );
  const chosen = rows.find(({ id }) => {
    const identity = { ...principal, agentId: id };
    return capability.eligible?.(parameters, identity) ?? !capability.visible;
  });
  return chosen ?? null;
}

export async function persistOperation(tx: Queryable, principal: Principal, agentId: string,
  prepared: ReturnType<typeof prepareOperation>, idempotencyKey: string) {
  const { input, capability, thread, runAt, dependsOn } = prepared;
  const capabilityId = capability.id;
  const agent = await getAgent(tx, principal, agentId);
  if (!agent.enabled) throw conflict("Agent is disabled");
  if (thread) await getCheckpoint(tx, principal, agentId, thread);
  const { rows } = await tx.query<Task>(
    `INSERT INTO tasks (tenant_id, agent_id, kind, input, idempotency_key, at_most_once, runtime, requested_by,
                        operation_stage, operation_policy, run_after, max_attempts)
     VALUES ($1, $2, 'operation', $3, $4, false, 'operator-kernel', $5, 'RECEIVED', 1, coalesce($6, clock_timestamp()), 5)
     ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING *`,
    [principal.tenantId, agentId, JSON.stringify(input), idempotencyKey, principal.principalId, runAt],
  );
  const task = rows[0];
  if (task) {
    for (const id of dependsOn) {
      const prerequisite = await getTask(tx, principal, id);
      if (prerequisite.kind !== "operation") throw notFound("Prerequisite operation");
      // Only the tenant owner can create a dependency across agents.
      if (prerequisite.agent_id !== agentId) requirePermission(principal, "admin");
      await tx.query("INSERT INTO operation_dependencies VALUES ($1, $2, $3)", [principal.tenantId, task.id, id]);
    }
    await append(tx, task.id, "RECEIVED", "received", { mode: "take_the_wheel", capability: capabilityId, actor: principal.principalId, dependsOn });
    await emit(tx, principal.tenantId, "task.queued", task.id, { agentId, capability: capabilityId });
    await tx.query("SELECT pg_notify($1, '')", [TASK_NOTIFY_CHANNEL]);
    return { task, created: true };
  }
  const existing = await tx.query<Task & { matches: boolean }>(
    `SELECT *, input = $4::jsonb AS matches FROM tasks
       WHERE tenant_id = $1 AND agent_id = $2 AND idempotency_key = $3 AND kind = 'operation'`,
    [principal.tenantId, agentId, idempotencyKey, JSON.stringify(input)],
  );
  if (!existing.rows[0]?.matches) throw conflict("idempotencyKey was already used for a different operation");
  const { matches: _matches, ...original } = existing.rows[0];
  return { task: original, created: false };
}

/** Return actionable operation state without returning inputs, evidence or prerequisite contents. */
export async function unfinishedOperations(q: Queryable, principal: Principal, agentId: string) {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query(
    `SELECT t.id, t.status, t.operation_stage, t.input->>'message' AS objective,
            t.input#>>'{operation,capability}' AS capability, t.run_after, t.updated_at, t.attempts,
            (SELECT count(*)::int FROM operation_dependencies d JOIN tasks p
              ON p.tenant_id = d.tenant_id AND p.id = d.prerequisite_id
              WHERE d.tenant_id = t.tenant_id AND d.operation_id = t.id
                AND p.operation_stage IS DISTINCT FROM 'VERIFIED_COMPLETE') AS outstanding_prerequisites
       FROM tasks t WHERE tenant_id = $1 AND agent_id = $2 AND kind = 'operation'
          AND status IN ('queued', 'running', 'needs_review')
       ORDER BY CASE WHEN status = 'needs_review' THEN 0 WHEN status = 'running' THEN 1 ELSE 2 END, run_after, id
       LIMIT 100`, [principal.tenantId, agentId],
  );
  return rows;
}

export async function operationDetails(q: Queryable, principal: Principal, taskId: string) {
  const task = await getTask(q, principal, taskId);
  if (task.kind !== "operation") throw notFound("Operation");
  const [history, evidence] = await Promise.all([
    q.query<Steps>("SELECT * FROM operation_history WHERE task_id = $1 ORDER BY id", [taskId]),
    q.query<Evidence>(`SELECT approach, verifier, facts, observed_at FROM operation_evidence WHERE task_id = $1 AND id = $2`,
      [taskId, task.verified_evidence_id]),
  ]);
  const { lease_token: _token, ...publicTask } = task;
  return { task: publicTask, history: history.rows, evidence: evidence.rows[0] ?? null };
}

function checkTransition(task: Task, stage: OperationStage) {
  if (!task.operation_stage || !TRANSITIONS[task.operation_stage]?.includes(stage)) {
    throw new Error(`Invalid operation transition ${task.operation_stage} → ${stage}`);
  }
}

async function learn(q: Queryable, task: Task, capability: string, parameters: Record<string, unknown>) {
  // Configured target IDs are stable across tasks. Do not learn from raw
  // documents, credentials, free-form objectives, or withheld outcomes.
  const scope = parameters.target ?? parameters.collection ?? null;
  return (await q.query<{ approach: string; verified: number; failed: number; failureCodes: string[] }>(
    `WITH recent AS (
       SELECT id FROM tasks WHERE tenant_id = $1 AND agent_id = $2 AND kind = 'operation'
         AND (input->'operation'->>'capability') = $3 AND finished_at IS NOT NULL
         AND coalesce(input#>>'{operation,parameters,target}', input#>>'{operation,parameters,collection}')
             IS NOT DISTINCT FROM $4::text
       ORDER BY finished_at DESC LIMIT 50
     )
     SELECT h.approach,
            count(*) FILTER (WHERE event = 'verified')::int AS verified,
            count(*) FILTER (WHERE event = 'attempt_failed')::int AS failed,
            coalesce(array_agg(DISTINCT h.detail->>'code' ORDER BY h.detail->>'code')
              FILTER (WHERE event = 'attempt_failed' AND h.detail ? 'code'), '{}') AS "failureCodes"
     FROM recent JOIN operation_history h ON h.task_id = recent.id
     WHERE h.approach IS NOT NULL AND (h.event = 'verified' OR
       (h.event = 'attempt_failed' AND h.detail->>'cause' NOT IN ('security', 'authorization')))
     GROUP BY h.approach ORDER BY h.approach`,
    [task.tenant_id, task.agent_id, capability, typeof scope === "string" ? scope : null],
  )).rows;
}

/** Drives one lease of an operator task. Research, dispatch and proof are durable under that same fenced lease. */
export async function runOperation(db: Db, task: Task, workerId: string, registry: CapabilityRegistry, signal: AbortSignal) {
  const operation = task.input.operation;
  const principal: Principal = { tenantId: task.tenant_id, principalId: task.requested_by ?? "", agentId: task.agent_id, role: "operator", name: "operator-kernel" };
  const stage = async (next: OperationStage, event: string, detail: Record<string, unknown> = {}, approach?: string) => {
    signal.throwIfAborted();
    await withTaskLease(db, task, workerId, async (tx, current) => {
      checkTransition(current, next);
      if (next === "EXECUTING") await requireObjectiveDispatch(tx, task);
      await tx.query("UPDATE tasks SET operation_stage = $2 WHERE id = $1", [task.id, next]);
      await append(tx, task.id, next, event, detail, approach);
    });
  };
  const stop = async (failure: Failure, detail: Record<string, unknown> = {}) => {
    signal.throwIfAborted();
    const diagnosed = describeFailure(failure);
    const next = diagnosed.classification === "authorization_restriction" && diagnosed.code !== "PROVIDER_DENIED" ? "AWAITING_AUTHORIZATION" : "BLOCKED";
    await withTaskLease(db, task, workerId, async (tx, current) => {
      checkTransition(current, next);
      await tx.query(
        `UPDATE tasks SET status = $2, operation_stage = $3, error = $4, finished_at = clock_timestamp(),
           lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL WHERE id = $1`,
        [task.id, next === "AWAITING_AUTHORIZATION" ? "needs_review" : "failed", next, failure.message],
      );
      await append(tx, task.id, next, "blocked", { ...detail, ...diagnosed });
      await emit(tx, task.tenant_id, next === "AWAITING_AUTHORIZATION" ? "task.needs_review" : "task.failed", task.id, { cause: failure.cause, code: failure.code });
    });
  };

  const hasAuthority = (q: Queryable = db) => taskAuthorityActive(q, task);
  const authorityExpired: Failure = { cause: "authorization", code: "AUTHORITY_EXPIRED", message: "The operation no longer has an authorized principal and agent" };
  const context: OperationContext = {
    db, principal, agentId: task.agent_id, operationId: task.id, signal,
    async authorizeWrite(q) {
      signal.throwIfAborted();
      await requireOperationDispatch(q, task, workerId);
      if (!(await hasAuthority(q))) throw new OperationFailure(authorityExpired);
    },
  };
  if (!(await hasAuthority())) return stop(authorityExpired);
  const capability = operation && registry.get(operation.capability);
  if (!operation || !capability) {
    const failure = describeFailure({ cause: "tool_unavailable", code: "CAPABILITY_MISSING",
      message: "The requested capability is unavailable on this worker" });
    if (!operation || task.attempts >= task.max_attempts) return stop(failure);
    return withTaskLease(db, task, workerId, async (tx, current) => {
      signal.throwIfAborted();
      await tx.query(`UPDATE tasks SET status='queued', run_after=clock_timestamp()+make_interval(secs=>$2),
        lease_owner=NULL, lease_token=NULL, lease_expires_at=NULL WHERE id=$1`, [task.id, 2 ** task.attempts]);
      await append(tx, task.id, current.operation_stage!, "capability_retry_scheduled", failure);
      await emit(tx, task.tenant_id, "task.queued", task.id, { reason: failure.code });
    });
  }
  const parameters = operation.parameters;
  if (capability.eligible && !capability.eligible(parameters, principal)) {
    return stop({ cause: "authorization", code: "CAPABILITY_GRANT_UNAVAILABLE", message: "The requested capability grant is unavailable" });
  }
  if (task.operation_stage === "RECEIVED") await stage("UNDERSTOOD", "understood", { capability: capability.id });
  const policy = (await db.query<Policy>("SELECT * FROM operator_policy WHERE version = $1", [task.operation_policy])).rows[0]!;
  const checkpoint = task.input.threadKey ? await getCheckpoint(db, principal, task.agent_id, task.input.threadKey) : null;
  const learned = await learn(db, task, capability.id, parameters);
  await stage("RESEARCHING", "discovery_started", {
    capability: capability.id, catalog: capability.approaches.map(({ id }) => id),
    policy: task.operation_policy, learned, checkpointRevision: checkpoint?.revision ?? null,
  });
  const previous = (await db.query<{ approach: string }>(
    "SELECT approach FROM operation_history WHERE task_id = $1 AND event = 'attempt_started' ORDER BY id", [task.id],
  )).rows.map(({ approach }) => approach);
  const attempted = new Set(previous);
  const research = [];
  let discoveryFailure: Failure | null = null;
  const interruptedResearch = new Set<string>();
  for (const approach of capability.approaches.slice(0, policy.approach_limit)) {
    signal.throwIfAborted();
    if (!(await hasAuthority())) return stop(authorityExpired);
    try {
      const check = await approach.research(parameters, context);
      research.push({ approach, available: check.available });
      await stage("RESEARCHING", "approach_researched", { description: approach.description, ...check }, approach.id);
    } catch (error) {
      const failure = classifyFailure(error);
      discoveryFailure = failure;
      if (failure.retryable && !attempted.has(approach.id)) interruptedResearch.add(approach.id);
      research.push({ approach, available: false });
      await stage("RESEARCHING", "approach_researched", { available: false, ...failure }, approach.id);
      if (!describeFailure(failure).recoverable) return stop(failure);
    }
  }
  const scores = new Map(learned.map(({ approach, verified, failed }) => [approach, (verified + 1) / (verified + failed + 2)]));
  const available = research.filter((entry) => entry.available).map((entry) => entry.approach)
    .sort((a, b) => (scores.get(b.id) ?? 0.5) - (scores.get(a.id) ?? 0.5));
  await stage("PLANNED", "planned", { approaches: available.map(({ id }) => id), resumed: previous });
  let failure: Failure = { cause: "tool_unavailable", code: "NO_AVAILABLE_APPROACH", message: "No authorized approach could satisfy this operation" };
  let retried = attempted.size > 0;
  for (const approach of available.filter(({ id }) => !attempted.has(id))) {
    if (attempted.size >= policy.approach_limit) break;
    if (!(await hasAuthority())) return stop(authorityExpired);
    if (retried) {
      await stage("REPLANNING", "replanned", { nextApproach: approach.id });
      await stage("RETRYING", "retrying", { nextApproach: approach.id });
    }
    retried = true;
    await stage("EXECUTING", "attempt_started", {
      learnedStrategy: learned.some((entry) => entry.approach === approach.id && entry.verified > 0 && entry.failureCodes.length === 0)
        && learned.some((entry) => entry.failureCodes.length > 0),
    }, approach.id);
    attempted.add(approach.id);
    let facts: Record<string, unknown>;
    try {
      const candidate = await approach.execute(parameters, context);
      await stage("VERIFYING", "verification_started", { verifier: capability.verifier.id }, approach.id);
      if (!(await hasAuthority())) throw new OperationFailure(authorityExpired);
      const verdict = await capability.verifier.check(parameters, candidate, context);
      if (!verdict.passed) throw new OperationFailure(verdict.failure);
      facts = verdict.facts;
      if (!Object.keys(facts).length) throw new OperationFailure({
        cause: "verification_failed", code: "EMPTY_PROOF", message: "The independent verifier produced no evidence",
      });
    } catch (error) {
      signal.throwIfAborted();
      failure = classifyFailure(error);
      await stage("RECOVERING", "attempt_failed", { ...failure }, approach.id);
      if (!describeFailure(failure).recoverable) return stop(failure);
      continue;
    }
    return withTaskLease(db, task, workerId, async (tx, current) => {
      signal.throwIfAborted();
      checkTransition(current, "VERIFIED_COMPLETE");
      const id = (await tx.query<{ id: string }>(
        "INSERT INTO operation_evidence (task_id, approach, verifier, facts) VALUES ($1, $2, $3, $4) RETURNING id",
        [task.id, approach.id, capability.verifier.id, JSON.stringify(facts)],
      )).rows[0]!.id;
      await tx.query(
        `UPDATE tasks SET status = 'succeeded', operation_stage = 'VERIFIED_COMPLETE', verified_evidence_id = $2,
           output = $3, error = NULL, finished_at = clock_timestamp(), lease_owner = NULL, lease_token = NULL,
           lease_expires_at = NULL WHERE id = $1`,
        [task.id, id, JSON.stringify({ answer: "Verified against the acceptance criteria", retrieval: "operator", injected: [] })],
      );
      await append(tx, task.id, "VERIFIED_COMPLETE", "verified", { evidenceId: id, verifier: capability.verifier.id }, approach.id);
      await emit(tx, task.tenant_id, "task.succeeded", task.id, { evidenceId: id, verifier: capability.verifier.id });
    });
  }
  if (interruptedResearch.size && attempted.size < policy.approach_limit && task.attempts < task.max_attempts) {
    const backoffSeconds = Math.min(60, 2 ** task.attempts);
    return withTaskLease(db, task, workerId, async (tx, current) => {
      signal.throwIfAborted();
      checkTransition(current, "RECOVERING");
      await tx.query(
        `UPDATE tasks SET status = 'queued', operation_stage = 'RECOVERING', updated_at = clock_timestamp(),
            run_after = clock_timestamp() + make_interval(secs => $2), lease_owner = NULL, lease_token = NULL,
            lease_expires_at = NULL WHERE id = $1`, [task.id, backoffSeconds],
      );
      await append(tx, task.id, "RECOVERING", "research_retry_scheduled", {
        approaches: [...interruptedResearch], claim: task.attempts, backoffSeconds,
      });
      await emit(tx, task.tenant_id, "task.queued", task.id, { reason: "RESEARCH_RETRY" });
    });
  }
  if (failure.code === "NO_AVAILABLE_APPROACH" && discoveryFailure) failure = discoveryFailure;
  const lastFailure = failure;
  if ((research.length < policy.research_minimum || attempted.size < policy.attempt_minimum) && !attempted.size &&
      failure.code === "NO_AVAILABLE_APPROACH") {
    failure = { cause: "tool_unavailable", code: "AUTHORIZED_ALTERNATIVES_EXHAUSTED",
      message: "The capability catalog did not provide enough distinct authorized approaches to continue" };
  }
  return stop(failure, { researched: research.length, attempted: attempted.size, minimumResearch: policy.research_minimum, minimumAttempts: policy.attempt_minimum, lastFailure });
}

/** Reauthorize a blocked operation under an owner in the same tenant. Existing budgets and attempts still apply. */
export async function reauthorizeOperation(db: Db, principal: Principal, taskId: string): Promise<Task> {
  requirePermission(principal, "admin");
  return withTransaction(db, async (tx) => {
    const current = await getTask(tx, principal, taskId);
    if (current.kind !== "operation") throw notFound("Operation");
    const agent = await getAgent(tx, principal, current.agent_id);
    if (!agent.enabled) throw conflict("Agent is disabled");
    const { rows } = await tx.query<Task>(
      `UPDATE tasks SET status = 'queued', operation_stage = 'RECOVERING', requested_by = $3,
         error = NULL, finished_at = NULL, run_after = clock_timestamp(), updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND id = $2 AND kind = 'operation' AND operation_stage = 'AWAITING_AUTHORIZATION'
          AND attempts < max_attempts RETURNING *`,
      [principal.tenantId, taskId, principal.principalId],
    );
    const resumed = rows[0];
    if (!resumed) throw conflict("The operation is not awaiting authorization or has exhausted its restart budget");
    await append(tx, taskId, "RECOVERING", "reauthorized", { actor: principal.principalId, previousActor: current.requested_by });
    await emit(tx, principal.tenantId, "task.queued", taskId, { agentId: resumed.agent_id, reauthorizedBy: principal.principalId });
    await tx.query("SELECT pg_notify($1, '')", [TASK_NOTIFY_CHANNEL]);
    return resumed;
  });
}

/** Publish an auditable procedure from a verified run without copying its raw inputs or outputs. */
export async function promoteOperationProcedure(db: Db, principal: Principal, taskId: string) {
  requirePermission(principal, "admin");
  const { task, history, evidence } = await operationDetails(db, principal, taskId);
  if (task.operation_stage !== "VERIFIED_COMPLETE" || !evidence || !task.input.operation) {
    throw conflict("Only independently verified operations can yield a procedure");
  }
  const failures = history.filter((step) => step.event === "attempt_failed").map((step) =>
    `${step.approach}: ${String(step.detail.cause)} (${String(step.detail.code)})`);
  const content = [
    `Verified procedure for ${task.input.operation.capability}.`,
    `Use the ${evidence.approach} approach and independently check it with ${evidence.verifier}.`,
    failures.length ? `Observed failures in this run: ${failures.join(", ")}.` : "",
  ].filter(Boolean).join(" ");
  return observe(db, principal, task.agent_id, {
    content, source: `operation:${task.id}`, kind: "procedural", factKey: `operation:${task.id}:procedure`,
    idempotencyKey: `operation:${task.id}:procedure`,
  });
}

type Schedule = {
  id: string; tenant_id: string; agent_id: string; requested_by: string; next_run_at: Date;
  definition: Record<string, unknown>; interval_seconds: number; last_task_id: string | null;
};
export async function scheduleOperation(db: Db, registry: CapabilityRegistry, principal: Principal, agentId: string, body: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  if (body.runAt !== undefined || body.dependsOn !== undefined) throw badRequest("Recurring operations use firstRunAt and intervalSeconds");
  const registrationKey = text(body.idempotencyKey, "idempotencyKey", 200);
  const interval = body.intervalSeconds;
  if (typeof interval !== "number" || !Number.isSafeInteger(interval) || interval < 60 || interval > 2678400) {
    throw badRequest("intervalSeconds must be an integer from 60 through 2678400");
  }
  const first = instant(body.firstRunAt, "firstRunAt");
  const prepared = prepareOperation(registry, body);
  const { capability, parameters, thread } = prepared;
  const definition = { objective: prepared.input.message, capability: capability.id, mode: "take_the_wheel", parameters, ...(thread ? { threadKey: thread } : {}) };
  return withTransaction(db, async (tx) => {
    const agent = await getAgent(tx, principal, agentId);
    if (!agent.enabled) throw conflict("Agent is disabled");
    if (capability.eligible && !capability.eligible(parameters, { ...principal, agentId })) throw notFound("Capability grant");
    if (thread) await getCheckpoint(tx, principal, agentId, thread);
    const args = [principal.tenantId, agentId, principal.principalId, registrationKey, JSON.stringify(definition), interval, first];
    const { rows } = await tx.query<Schedule>(
      `INSERT INTO operation_schedules (tenant_id, agent_id, requested_by, registration_key, definition, interval_seconds, first_run_at, next_run_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, coalesce($7, clock_timestamp()))
       ON CONFLICT (tenant_id, agent_id, requested_by, registration_key) DO NOTHING RETURNING *`, args,
    );
    if (rows[0]) return rows[0];
    const recorded = (await tx.query<Schedule>(
      `SELECT * FROM operation_schedules WHERE tenant_id = $1 AND agent_id = $2 AND requested_by = $3
         AND registration_key = $4 AND definition = $5::jsonb AND interval_seconds = $6
         AND first_run_at IS NOT DISTINCT FROM $7::timestamptz`, args,
    )).rows[0];
    if (!recorded) throw conflict("idempotencyKey was already used for a different schedule");
    return recorded;
  });
}

export async function pauseOperationSchedule(q: Queryable, principal: Principal, value: string) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const id = uuid(value, "schedule ID");
  const { rows } = await q.query<Schedule>(
    `UPDATE operation_schedules SET paused_at = coalesce(paused_at, clock_timestamp())
      WHERE tenant_id = $1 AND id = $2 RETURNING *`, [principal.tenantId, id],
  );
  if (!rows[0]) throw notFound("Schedule");
  return rows[0];
}

export async function operationSchedules(q: Queryable, principal: Principal, agentId: string) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  await getAgent(q, principal, agentId);
  return (await q.query<Schedule>(
    "SELECT * FROM operation_schedules WHERE tenant_id = $1 AND agent_id = $2 ORDER BY next_run_at, id LIMIT 100",
    [principal.tenantId, agentId],
  )).rows;
}

/** Competing workers lock one due schedule. The occurrence and its task are committed together. */
export async function dispatchDueOperation(db: Db, registry: CapabilityRegistry) {
  return withTransaction(db, async (tx) => {
    const entry = (await tx.query<Schedule>(
      `SELECT s.* FROM operation_schedules s WHERE s.paused_at IS NULL AND s.next_run_at <= statement_timestamp()
       AND (s.retry_after IS NULL OR s.retry_after <= statement_timestamp())
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.tenant_id = s.tenant_id AND t.id = s.last_task_id
         AND t.status IN ('queued', 'running', 'needs_review'))
       ORDER BY s.next_run_at, s.id FOR UPDATE OF s SKIP LOCKED LIMIT 1`,
    )).rows[0];
    if (!entry) return;
    const pause = (reason: string) => tx.query("UPDATE operation_schedules SET paused_at = clock_timestamp(), last_error = $2 WHERE id = $1", [entry.id, reason]);
    const auth = (await tx.query(
      `SELECT 1 FROM principals p JOIN agents a ON a.tenant_id = p.tenant_id AND a.id = $3 AND a.enabled
        WHERE p.tenant_id = $1 AND p.id = $2 AND p.role = 'owner' AND p.enabled AND p.agent_id IS NULL
        AND EXISTS (SELECT 1 FROM api_tokens t WHERE t.principal_id = p.id AND t.revoked_at IS NULL
          AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp()))`, [entry.tenant_id, entry.requested_by, entry.agent_id],
    )).rowCount === 1;
    if (!auth) { await pause("Schedule authority or agent is unavailable"); return; }
    if (!registry.get(String(entry.definition.capability))) {
      await tx.query("UPDATE operation_schedules SET retry_after = clock_timestamp() + interval '1 minute', last_error = $2 WHERE id = $1",
        [entry.id, "Capability is unavailable on the worker"]);
      return;
    }
    const principal: Principal = { tenantId: entry.tenant_id, principalId: entry.requested_by, role: "owner", name: "schedule" };
    let prepared;
    try { prepared = prepareOperation(registry, entry.definition); }
    catch (error) {
      if (!(error instanceof AppError) || error.status >= 500) throw error;
      await pause("Schedule parameters no longer match the capability contract");
      return;
    }
    if (prepared.capability.eligible && !prepared.capability.eligible(prepared.parameters, { ...principal, agentId: entry.agent_id })) {
      await pause("Scheduled capability grant is unavailable"); return;
    }
    const key = operationKey("schedule", [entry.id, entry.next_run_at.toISOString()]);
    const { task } = await persistOperation(tx, principal, entry.agent_id, prepared, key);
    await tx.query(
      `UPDATE operation_schedules SET last_task_id = $2, last_error = NULL, retry_after = NULL,
         next_run_at = greatest(next_run_at, clock_timestamp()) + make_interval(secs => interval_seconds)
       WHERE id = $1`, [entry.id, task.id],
    );
  });
}
