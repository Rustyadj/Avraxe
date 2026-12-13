import { getAgent } from "../agents/agents.ts";
import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { chooseOperationAgent, operationKey, persistOperation, prepareOperation } from "../operations/kernel.ts";
import { classifyFailure, describeFailure, OperationFailure, type Failure, type CapabilityRegistry } from "../operations/registry.ts";
import { assembleContext } from "../lib/neural-engine/context-assembly.ts";
import { recall } from "../memory/retrieval.ts";
import type { Embedder } from "../memory/embeddings.ts";
import type { RuntimeRegistry } from "../runtimes/runtime.ts";
import { recoveryAdvice, RESOURCEFULNESS_DIRECTIVE, type FailureClass } from "../recovery/policy.ts";
import { instant, object, text, uuid } from "../validate.ts";
import { objectivePlannerDirectives } from "./planner-directives.ts";

const MAX_PLANS = 3;
const MAX_CLAIMS = 6;
const MAX_STEPS = 12;
const LEASE_SECONDS = 120;
const ACCEPTANCE_CAPABILITIES = new Set(["memory.verify", "http.health", "workspace.file.verify", "web.browser.quote", "workspace.shell.inspect", "workspace.browser.inspect"]);
const KEY = /^[a-z][a-z0-9_-]{0,39}$/;
const RECHECKABLE_AUTHORIZATION = ["sponsor_authority_expired", "acceptance_agent_disabled", "acceptance_grant_unavailable"];

type Objective = {
  id: string; tenant_id: string; planner_id: string; planner_mode: "external" | "model" | "hermes"; owner_id: string; goal: string; deadline: Date | null;
  planning_client: string | null; deadline_warned: boolean; stage: string; revision: number; claims: number; lease_token: string | null;
  lease_principal_id: string | null; lease_until: Date | null; executor_ids: string[]; allowed_capabilities: string[];
  acceptance_agent_id: string; acceptance: Record<string, unknown>; acceptance_task_id: string | null; evidence_id: string | null;
};
type Result = { step_key: string; task_id: string; agent_id: string; status: string; stage: string; evidence: string | null;
  failure_cause: string | null; failure_code: string | null; failure_classification: FailureClass | null; verifier?: string | null; observed_at?: Date | null };

function publicObjective({ lease_token: _secret, lease_principal_id: _holder, ...record }: Objective, planner = false) {
  return planner ? { ...record, acceptance: { capability: record.acceptance.capability, objective: record.acceptance.objective } } : record;
}
function ownerFor(row: Objective): Principal {
  return { tenantId: row.tenant_id, principalId: row.owner_id, role: "owner", name: "objective sponsor" };
}
async function log(q: Queryable, row: Objective, event: string, detail: object) {
  await q.query("INSERT INTO objective_events (tenant_id, objective_id, event, detail) VALUES ($1,$2,$3,$4)",
    [row.tenant_id, row.id, event, JSON.stringify(detail)]);
}
async function sponsorActive(q: Queryable, row: Objective) {
  return (await q.query(
    `SELECT 1 FROM principals p WHERE tenant_id = $1 AND id = $2 AND role = 'owner' AND enabled AND agent_id IS NULL
       AND EXISTS (SELECT 1 FROM api_tokens t WHERE t.principal_id = p.id AND t.revoked_at IS NULL
         AND (t.expires_at IS NULL OR t.expires_at > statement_timestamp()))`, [row.tenant_id, row.owner_id],
  )).rowCount === 1;
}
function operation(registry: CapabilityRegistry, body: Record<string, unknown>) {
  // A planner may describe a bounded operation. Identity, scheduling and dependencies belong to the kernel.
  return prepareOperation(registry, { objective: body.objective, capability: body.capability,
    parameters: body.parameters, mode: "take_the_wheel" });
}
function boundedList(value: unknown, label: string) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_STEPS) {
    throw badRequest(`${label} must contain between one and ${MAX_STEPS} entries`);
  }
  return value as unknown[];
}

export async function createObjective(db: Db, registry: CapabilityRegistry, principal: Principal, plannerId: string, body: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const goal = text(body.goal, "goal", 4000);
  const key = text(body.idempotencyKey, "idempotencyKey", 200);
  const executors = [...new Set(boundedList(body.executorIds ?? [plannerId], "executorIds").map((value) => uuid(value, "executorId")))].sort();
  const capabilities = [...new Set(boundedList(body.allowedCapabilities, "allowedCapabilities")
    .map((value) => text(value, "capability", 100)))].sort();
  for (const name of capabilities) if (!registry.get(name)) throw notFound("Capability");
  const acceptance = operation(registry, object(body.acceptance));
  if (!ACCEPTANCE_CAPABILITIES.has(acceptance.capability.id)) throw badRequest("Choose a supported independent acceptance capability");
  const acceptanceAgent = body.acceptanceAgentId === undefined ? plannerId : uuid(body.acceptanceAgentId, "acceptanceAgentId");
  if (acceptance.capability.eligible && !acceptance.capability.eligible(acceptance.parameters, { ...principal, agentId: acceptanceAgent })) {
    throw notFound("Acceptance capability grant");
  }
  const deadline = instant(body.deadline, "deadline");
  const plannerMode = body.plannerMode ?? "external";
  if (plannerMode !== "external" && plannerMode !== "model" && plannerMode !== "hermes") {
    throw badRequest("plannerMode must be external, model, or hermes");
  }
  const definition = { objective: acceptance.input.message, capability: acceptance.capability.id, parameters: acceptance.parameters };
  return withTransaction(db, async (tx) => {
    for (const id of new Set([plannerId, acceptanceAgent, ...executors])) {
      if (!(await getAgent(tx, principal, id)).enabled) throw conflict("An objective agent is disabled");
    }
    const args = [principal.tenantId, plannerId, principal.principalId, goal, key, executors, capabilities, acceptanceAgent,
      JSON.stringify(definition), deadline, plannerMode];
    const row = (await tx.query<Objective>(
      `INSERT INTO agent_objectives
         (tenant_id, planner_id, owner_id, goal, registration_key, executor_ids, allowed_capabilities, acceptance_agent_id, acceptance, deadline, planner_mode)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (tenant_id, owner_id, registration_key) DO NOTHING RETURNING *`, args,
    )).rows[0];
    if (row) {
      await log(tx, row, "received", { plannerId, executorIds: executors });
      await emit(tx, row.tenant_id, "objective.received", row.id, { plannerId });
      return publicObjective(row);
    }
    const replay = (await tx.query<Objective>(
      `SELECT * FROM agent_objectives WHERE tenant_id=$1 AND planner_id=$2 AND owner_id=$3 AND goal=$4 AND registration_key=$5
         AND executor_ids=$6 AND allowed_capabilities=$7 AND acceptance_agent_id=$8 AND acceptance=$9::jsonb
         AND deadline IS NOT DISTINCT FROM $10::timestamptz AND planner_mode=$11`, args,
    )).rows[0];
    if (!replay) throw conflict("idempotencyKey was already used for a different objective");
    return publicObjective(replay);
  });
}

async function readObjective(q: Queryable, principal: Principal, id: string, locked = false) {
  requirePermission(principal, "read");
  const { rows } = await q.query<Objective>(
    `SELECT * FROM agent_objectives WHERE tenant_id=$1 AND id=$2 AND ($3::uuid IS NULL OR planner_id=$3)
       ${locked ? "FOR UPDATE" : ""}`, [principal.tenantId, id, principal.agentId ?? null],
  );
  if (!rows[0]) throw notFound("Objective");
  return rows[0];
}
export async function objectiveInbox(q: Queryable, principal: Principal, includeDone = false) {
  requirePermission(principal, "read");
  return (await q.query<Objective>(
    `SELECT * FROM agent_objectives WHERE tenant_id=$1 AND ($2::uuid IS NULL OR planner_id=$2)
       AND ($3::boolean OR stage NOT IN ('VERIFIED_COMPLETE','BLOCKED'))
       ORDER BY CASE WHEN $3::boolean THEN created_at END DESC, deadline NULLS LAST, created_at, id LIMIT 50`,
    [principal.tenantId, principal.agentId ?? null, includeDone],
  )).rows.map((row) => publicObjective(row, Boolean(principal.agentId)));
}

async function results(q: Queryable, row: Objective, allRevisions = false): Promise<(Result & { revision: number })[]> {
  return (await q.query<Result & { revision: number }>(
    `SELECT s.revision, s.step_key, t.id AS task_id, t.agent_id, t.status, t.operation_stage AS stage, t.verified_evidence_id AS evidence,
            proof.verifier, proof.observed_at, fault.detail->>'cause' AS failure_cause, fault.detail->>'code' AS failure_code, fault.detail->>'classification' AS failure_classification
       FROM objective_steps s JOIN tasks t ON t.tenant_id=s.tenant_id AND t.id=s.task_id
       LEFT JOIN operation_evidence proof ON proof.task_id=t.id AND proof.id=t.verified_evidence_id
       LEFT JOIN LATERAL (SELECT h.detail FROM operation_history h WHERE h.task_id=t.id
         AND h.event IN ('blocked','kernel_failed') ORDER BY h.id DESC LIMIT 1) fault ON true
       WHERE s.tenant_id=$1 AND s.objective_id=$2 AND ($3::int IS NULL OR s.revision=$3) ORDER BY s.revision, s.step_key`,
    [row.tenant_id, row.id, allRevisions ? null : row.revision],
  )).rows;
}

export async function objectiveDetails(q: Queryable, principal: Principal, id: string) {
  const row = await readObjective(q, principal, id);
  const events = (await q.query(
    "SELECT event, detail, recorded_at FROM objective_events WHERE tenant_id=$1 AND objective_id=$2 ORDER BY id LIMIT 200",
    [row.tenant_id, row.id],
  )).rows;
  const verifiedWork = (await q.query(
    `SELECT DISTINCT t.id AS task_id, e.id AS evidence_id, e.verifier, e.observed_at
       FROM objective_steps s JOIN tasks t ON t.tenant_id=s.tenant_id AND t.id=s.task_id
       JOIN operation_evidence e ON e.task_id=t.id AND e.id=t.verified_evidence_id
       WHERE s.tenant_id=$1 AND s.objective_id=$2 ORDER BY e.observed_at, t.id`, [row.tenant_id, row.id],
  )).rows;
  const lastBlocker = events.findLast(({ event }) =>
    ["managed_planning_failed", "external_planning_failed", "boundary_or_budget", "objective_deadline_expired",
      "planning_budget_exhausted", "planning_lease_expired", "sponsor_authority_expired", "acceptance_agent_disabled", "acceptance_grant_unavailable",
      "acceptance_prerequisite_unavailable"].includes(event));
  const incomplete = row.stage === "BLOCKED" || row.stage === "AWAITING_AUTHORIZATION";
  const outcome = row.stage === "VERIFIED_COMPLETE" ? "complete" : incomplete ? verifiedWork.length ? "partial" : "blocked" : "pending";
  const stepHistory = await results(q, row, true);
  return { objective: publicObjective(row, Boolean(principal.agentId)), steps: stepHistory.filter(({ revision }) => revision === row.revision), stepHistory, events,
    recovery: { directive: RESOURCEFULNESS_DIRECTIVE, outcome, verifiedWork, blocker: incomplete ? lastBlocker?.detail ?? null : null } };
}

function requirePlanner(principal: Principal) {
  requirePermission(principal, "write");
  if (!principal.agentId) throw forbidden();
}
const leaseClear = "lease_token=NULL, lease_until=NULL, lease_principal_id=NULL";
const awake = "updated_at=clock_timestamp(), next_check=clock_timestamp()";

export async function claimObjective(db: Db, principal: Principal, id: string, client: unknown = "mcp") {
  if (client !== "mcp" && client !== "codex" && client !== "claude" && client !== "hermes") throw badRequest("Unknown planning client");
  requirePlanner(principal);
  return withTransaction(db, async (tx) => {
    const prior = await readObjective(tx, principal, id, true);
    if (prior.planner_mode !== "external" || !(await sponsorActive(tx, prior))) throw forbidden();
    const agent = await getAgent(tx, principal, prior.planner_id);
    if (!agent.enabled || ((agent.runtime === "codex" || agent.runtime === "claude") && agent.runtime !== client)) throw forbidden();
    const row = (await tx.query<Objective>(
      `UPDATE agent_objectives SET stage='PLANNING', claims=claims+1, lease_token=gen_random_uuid(),
          lease_until=clock_timestamp()+make_interval(secs=>$3), lease_principal_id=$2, planning_client=$6, ${awake}
        WHERE id=$1 AND (planning_client IS NULL OR planning_client=$6)
          AND (model_retry_at IS NULL OR model_retry_at<=clock_timestamp()) AND claims<$4 AND revision<$5 AND (deadline IS NULL OR deadline>clock_timestamp())
          AND (stage IN ('RECEIVED','REPLANNING') OR stage='PLANNING' AND lease_until<=clock_timestamp()) RETURNING *`,
      [id, principal.principalId, LEASE_SECONDS, MAX_CLAIMS, MAX_PLANS, client],
    )).rows[0];
    if (!row) throw conflict("Objective cannot be claimed with the current state or budget");
    await log(tx, row, "planning_claimed", { client, claim: row.claims, priorStage: prior.stage, principalId: principal.principalId });
    const stepHistory = await results(tx, row, true);
    return { objective: publicObjective(row, true), leaseToken: row.lease_token,
      previousSteps: stepHistory.filter(({ revision }) => revision === row.revision), stepHistory };
  });
}

async function fenced(q: Queryable, principal: Principal, id: string, token: unknown) {
  const row = await readObjective(q, principal, id, true);
  const lease = await q.query(`SELECT 1 FROM agent_objectives WHERE id=$1 AND stage='PLANNING'
    AND lease_token=$2 AND lease_principal_id=$3 AND lease_until>clock_timestamp() AND (deadline IS NULL OR deadline>clock_timestamp())`,
    [id, uuid(token, "leaseToken"), principal.principalId]);
  if (lease.rowCount !== 1) throw conflict("Planning lease is missing or expired");
  if (!(await sponsorActive(q, row))) throw forbidden();
  return row;
}
export async function reportObjectiveProgress(db: Db, principal: Principal, id: string, body: Record<string, unknown>) {
  requirePlanner(principal);
  const note = text(body.note, "note", 1000);
  return withTransaction(db, async (tx) => {
    const row = await fenced(tx, principal, id, body.leaseToken);
    const count = (await tx.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM objective_events WHERE tenant_id=$1 AND objective_id=$2 AND event='planner_note'",
      [row.tenant_id, row.id],
    )).rows[0]!.count;
    // Notes keep a live planning client leased, without allowing an unbounded session or event stream.
    if (count >= 30) throw conflict("Objective progress note budget is exhausted");
    await tx.query(`UPDATE agent_objectives SET lease_until=clock_timestamp()+make_interval(secs=>$2), ${awake} WHERE id=$1`,
      [id, LEASE_SECONDS]);
    await log(tx, row, "planner_note", { claim: row.claims, note, principalId: principal.principalId });
    return { recorded: true };
  });
}

export async function submitObjectivePlan(db: Db, registry: CapabilityRegistry, principal: Principal, id: string, body: Record<string, unknown>) {
  requirePlanner(principal);
  const rationale = text(body.rationale, "rationale", 2000);
  const proposals = boundedList(body.steps, "steps").map(object);
  const test = body.hypothesis === undefined ? null : object(body.hypothesis);
  const hypothesis = test && {
    statement: text(test.statement, "hypothesis statement", 600),
    expected: text(test.expected, "expected evidence", 600),
    stepKey: text(test.stepKey, "hypothesis step key", 40),
  };
  return withTransaction(db, async (tx) => {
    const row = await fenced(tx, principal, id, body.leaseToken);
    const sponsor = ownerFor(row);
    const revision = row.revision + 1;
    const recorded = new Map<string, string>();
    const reused: string[] = [];
    if (hypothesis) {
      const probe = proposals.find(({ key }) => typeof key === "string" && key.trim() === hypothesis.stepKey);
      if (!probe || !ACCEPTANCE_CAPABILITIES.has(String(probe.capability).trim())) {
        throw badRequest("A hypothesis must point to an independent read-only plan step");
      }
    }
    for (const item of proposals) {
      const key = text(item.key, "step key", 40);
      if (!KEY.test(key) || recorded.has(key)) throw badRequest("Step keys must be unique lower-case identifiers");
      const deps = item.dependsOn ?? [];
      if (!Array.isArray(deps) || deps.length > MAX_STEPS) throw badRequest("Invalid step dependencies");
      const predecessors = deps.map((dependency: unknown) => {
        const task = typeof dependency === "string" ? recorded.get(dependency) : undefined;
        if (!task) throw badRequest("Each dependency must refer to an earlier step in this plan");
        return task;
      });
      const request = operation(registry, item);
      if (!row.allowed_capabilities.includes(request.capability.id)) throw forbidden();
      request.dependsOn = [...new Set(predecessors)].sort();
      if (request.dependsOn.length) Object.assign(request.input, { dependsOn: request.dependsOn });
      const previous = (await tx.query<{ id: string; agent_id: string }>(
        `SELECT t.id,t.agent_id FROM objective_steps s JOIN tasks t ON t.tenant_id=s.tenant_id AND t.id=s.task_id
         JOIN agents a ON a.tenant_id=t.tenant_id AND a.id=t.agent_id AND a.enabled
         WHERE s.tenant_id=$1 AND s.objective_id=$2 AND t.verified_evidence_id IS NOT NULL AND t.status='succeeded'
           AND t.input->'operation'=$4::jsonb AND coalesce(t.input->'dependsOn','[]'::jsonb)=$5::jsonb
           AND t.agent_id=ANY($6::uuid[]) AND NOT(t.id=ANY($7::uuid[]))
         ORDER BY (s.step_key=$3) DESC,s.revision DESC,s.step_key LIMIT 1`,
        [row.tenant_id, id, key, JSON.stringify(request.input.operation), JSON.stringify(request.dependsOn),
          row.executor_ids, [...recorded.values()]],
      )).rows[0];
      let taskId;
      if (previous &&
        (request.capability.eligible?.(request.parameters, { ...sponsor, agentId: previous.agent_id }) ?? !request.capability.visible)) {
        taskId = previous.id;
        reused.push(key);
      } else {
        const agent = await chooseOperationAgent(tx, sponsor, request.capability, request.parameters, row.executor_ids);
        if (!agent) throw conflict("No eligible agent is available for a plan step");
        const { task } = await persistOperation(tx, sponsor, agent.id, request, operationKey("objective-step", [id, String(revision), key]));
        taskId = task.id;
      }
      recorded.set(key, taskId);
      await tx.query("INSERT INTO objective_steps VALUES ($1,$2,$3,$4,$5)", [row.tenant_id, id, revision, key, taskId]);
    }
    await tx.query(`UPDATE agent_objectives SET stage='EXECUTING', revision=$2, acceptance_task_id=NULL,
      ${leaseClear}, ${awake} WHERE id=$1`, [id, revision]);
    await log(tx, row, "plan_accepted", { revision, rationale, reused, steps: Object.fromEntries(recorded),
      ...(hypothesis ? { hypothesis } : {}) });
    return { revision, steps: Object.fromEntries(recorded) };
  });
}

async function move(q: Queryable, row: Objective, stage: string, event: string, detail: object) {
  await q.query(`UPDATE agent_objectives SET stage=$2, ${leaseClear}, ${awake} WHERE id=$1`, [row.id, stage]);
  await log(q, row, event, detail);
  if (stage === "BLOCKED" || stage === "AWAITING_AUTHORIZATION") {
    await emit(q, row.tenant_id, "objective.blocked", row.id, { plannerId: row.planner_id, stage });
  }
}
function bindingStep(value: Result) {
  return value.failure_cause === "security" || value.failure_code === "PROVIDER_DENIED" || value.failure_classification === "binding_provider_restriction"
    || value.failure_classification === "security_restriction" || value.failure_classification === "missing_credentials";
}

async function rejectPlan(q: Queryable, row: Objective, failures: Result[]) {
  const authorization = failures.some((v) => v.status === "needs_review" || v.failure_cause === "authorization");
  const stage = failures.some(bindingStep) ? "BLOCKED" : authorization ? "AWAITING_AUTHORIZATION" : row.revision >= MAX_PLANS ? "BLOCKED" : "REPLANNING";
  if (failures.some(bindingStep)) await holdQueuedSteps(q, row);
  const blockers = failures.map((failure) => {
    const classification = failure.failure_classification ?? (failure.failure_cause === "security" ? "security_restriction"
      : failure.status === "needs_review" || failure.failure_cause === "authorization" ? "authorization_restriction" : "technical_limitation");
    return { ...failure, ...recoveryAdvice(classification) };
  });
  await move(q, row, stage, stage === "REPLANNING" ? "new_plan_needed" : "boundary_or_budget", { failures: blockers, revision: row.revision });
  if (stage === "REPLANNING") {
    // A committed plan finished with an operational failure. A fresh, explicitly
    // selected external planner can take the next revision.
    await q.query("UPDATE agent_objectives SET planning_client=NULL, model_retry_at=NULL WHERE id=$1", [row.id]);
    await emit(q, row.tenant_id, "objective.replanning", row.id, { plannerId: row.planner_id, stage });
  }
}

async function holdQueuedSteps(q: Queryable, row: Objective, reason = "OBJECTIVE_BOUNDARY") {
  const cancelled = await q.query<{ id: string }>(`
    UPDATE tasks t SET status='cancelled', operation_stage='BLOCKED', finished_at=clock_timestamp(), updated_at=clock_timestamp(),
      error=$4
    WHERE t.tenant_id=$1 AND t.status='queued' AND (t.id=$5 OR EXISTS (
      SELECT 1 FROM objective_steps s WHERE s.tenant_id=$1 AND s.objective_id=$2 AND s.revision=$3 AND s.task_id=t.id
    )) RETURNING t.id`, [row.tenant_id, row.id, row.revision, reason === "DEADLINE_EXPIRED" ? "Objective deadline expired" : "Objective stopped at a binding restriction", row.acceptance_task_id]);
  for (const { id } of cancelled.rows) {
    await q.query("INSERT INTO operation_history (task_id,stage,event,detail) VALUES ($1,'BLOCKED','objective_stopped',jsonb_build_object('code',$2::text))", [id, reason]);
    await emit(q, row.tenant_id, "task.cancelled", id, { reason });
  }
}

export async function advanceObjective(db: Db, registry: CapabilityRegistry) {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<Objective>(
      `SELECT * FROM agent_objectives o WHERE next_check<=statement_timestamp() AND (
         stage IN ('RECEIVED','PLANNING','EXECUTING','REPLANNING','VERIFYING')
         OR (stage='AWAITING_AUTHORIZATION' AND (SELECT e.event FROM objective_events e
           WHERE e.tenant_id=o.tenant_id AND e.objective_id=o.id ORDER BY e.id DESC LIMIT 1)=ANY($1::text[]))
       ) ORDER BY next_check,id FOR UPDATE SKIP LOCKED LIMIT 1`, [RECHECKABLE_AUTHORIZATION],
    );
    const row = rows[0];
    if (!row) return;
    const now = Date.now();
    const waitingForAuthority = row.stage === "AWAITING_AUTHORIZATION";
    await tx.query("UPDATE agent_objectives SET next_check=clock_timestamp()+make_interval(secs=>$2) WHERE id=$1",
      [row.id, waitingForAuthority ? 30 : 5]);
    if (row.deadline && row.deadline.getTime() <= now) {
      await holdQueuedSteps(tx, row, "DEADLINE_EXPIRED");
      return move(tx, row, "BLOCKED", "objective_deadline_expired", {
        failure: describeFailure({ cause: "technical", classification: "genuine_impossibility",
          code: "DEADLINE_EXPIRED", message: "The objective deadline has passed" }),
      });
    }
    if (!(await sponsorActive(tx, row))) {
      if (waitingForAuthority) return;
      await move(tx, row, "AWAITING_AUTHORIZATION", "sponsor_authority_expired", { priorStage: row.stage });
      return;
    }
    if (waitingForAuthority) {
      const hold = (await tx.query<{ event: string; prior_stage: string | null }>(
        `SELECT event, detail->>'priorStage' AS prior_stage FROM objective_events
           WHERE tenant_id=$1 AND objective_id=$2 ORDER BY id DESC LIMIT 1`, [row.tenant_id, row.id],
      )).rows[0];
      if (!hold) return;
      if (hold.event === "sponsor_authority_expired") {
        const prior = hold.prior_stage === "PLANNING" ? "REPLANNING" : hold.prior_stage;
        if (prior && ["RECEIVED", "REPLANNING", "EXECUTING", "VERIFYING"].includes(prior)) {
          await move(tx, row, prior, "sponsor_authority_restored", { resumedStage: prior });
        }
        return;
      }
      const sponsor = ownerFor(row);
      if (!registry.get(String(row.acceptance.capability)) || !(await getAgent(tx, sponsor, row.acceptance_agent_id)).enabled) return;
      const acceptance = operation(registry, row.acceptance);
      if (acceptance.capability.eligible && !acceptance.capability.eligible(acceptance.parameters, { ...sponsor, agentId: row.acceptance_agent_id })) return;
      await move(tx, row, "EXECUTING", "acceptance_authority_restored", { revision: row.revision });
      return;
    }
    if (row.deadline && !row.deadline_warned && row.deadline.getTime() - now <= 300_000) {
      await tx.query("UPDATE agent_objectives SET deadline_warned=true WHERE id=$1", [row.id]);
      await log(tx, row, "deadline_approaching", { deadline: row.deadline });
      await emit(tx, row.tenant_id, "objective.deadline_approaching", row.id, { plannerId: row.planner_id, deadline: row.deadline });
    }
    if (row.stage === "PLANNING" && row.lease_until && row.lease_until.getTime() <= now) {
      return move(tx, row, row.claims >= MAX_CLAIMS ? "BLOCKED" : "REPLANNING", "planning_lease_expired", {
        claim: row.claims, failure: describeFailure({ cause: "technical", classification: "temporary_service_failure",
          code: "PLANNER_LEASE_EXPIRED", message: "The planning client did not finish within its lease", retryable: true }),
      });
    }
    if (["RECEIVED", "REPLANNING"].includes(row.stage) && row.claims >= MAX_CLAIMS) {
      return move(tx, row, "BLOCKED", "planning_budget_exhausted", { claims: row.claims });
    }
    if (row.stage === "EXECUTING") {
      const steps = await results(tx, row);
      if (steps.some(bindingStep)) return rejectPlan(tx, row, steps.filter(bindingStep));
      if (!steps.length || steps.some((item) => ["queued", "running"].includes(item.status))) return;
      const plan = (await tx.query<{ step_key: string }>(
        `SELECT detail#>>'{hypothesis,stepKey}' AS step_key FROM objective_events
         WHERE tenant_id=$1 AND objective_id=$2 AND event='plan_accepted' AND detail->>'revision'=$3
           AND detail ? 'hypothesis'`, [row.tenant_id, row.id, String(row.revision)],
      )).rows[0];
      const probe = steps.find((step) => step.step_key === plan?.step_key);
      if (probe) await log(tx, row, "hypothesis_check_finished", {
        revision: row.revision, stepKey: probe.step_key, taskId: probe.task_id,
        outcome: probe.evidence ? "verified" : probe.failure_cause === "verification_failed" ? "failed_verification" : "inconclusive",
        evidenceId: probe.evidence, verifier: probe.verifier, failureCode: probe.failure_code,
      });
      const failures = steps.filter(({ evidence }) => !evidence);
      if (failures.length) return rejectPlan(tx, row, failures);
      const sponsor = ownerFor(row);
      if (!registry.get(String(row.acceptance.capability))) {
        await tx.query("UPDATE agent_objectives SET next_check=clock_timestamp()+interval '1 minute' WHERE id=$1", [row.id]);
        // The missing verifier may be local to a worker during a rolling release.
        const prior = await tx.query("SELECT 1 FROM objective_events WHERE tenant_id=$1 AND objective_id=$2 AND event='acceptance_prerequisite_unavailable'", [row.tenant_id, row.id]);
        if (!prior.rowCount) await log(tx, row, "acceptance_prerequisite_unavailable", {
          failure: describeFailure({ cause: "tool_unavailable", code: "CAPABILITY_MISSING", message: "The acceptance capability is unavailable on this worker" }),
        });
        return;
      }
      if (!(await getAgent(tx, sponsor, row.acceptance_agent_id)).enabled) {
        return move(tx, row, "AWAITING_AUTHORIZATION", "acceptance_agent_disabled", {});
      }
      const acceptance = operation(registry, row.acceptance);
      if (acceptance.capability.eligible && !acceptance.capability.eligible(acceptance.parameters, { ...sponsor, agentId: row.acceptance_agent_id })) {
        return move(tx, row, "AWAITING_AUTHORIZATION", "acceptance_grant_unavailable", {});
      }
      const { task } = await persistOperation(tx, sponsor, row.acceptance_agent_id, acceptance, operationKey("objective-acceptance", [row.id, String(row.revision)]));
      await tx.query(`UPDATE agent_objectives SET stage='VERIFYING', acceptance_task_id=$2, ${awake} WHERE id=$1`, [row.id, task.id]);
      return log(tx, row, "acceptance_dispatched", { taskId: task.id, revision: row.revision, prerequisites: steps.map((step) => step.task_id) });
    }
    if (row.stage === "VERIFYING") {
      const task = (await tx.query<Result>(
        `SELECT t.status,t.verified_evidence_id AS evidence, fault.detail->>'cause' AS failure_cause, fault.detail->>'code' AS failure_code, fault.detail->>'classification' AS failure_classification
         FROM tasks t LEFT JOIN LATERAL (SELECT h.detail FROM operation_history h WHERE h.task_id=t.id
           AND h.event IN ('blocked','kernel_failed') ORDER BY h.id DESC LIMIT 1) fault ON true
         WHERE t.tenant_id=$1 AND t.id=$2`, [row.tenant_id, row.acceptance_task_id],
      )).rows[0];
      if (!task || ["queued", "running"].includes(task.status)) return;
      if (!task.evidence) return rejectPlan(tx, row, [task]);
      await tx.query(`UPDATE agent_objectives SET stage='VERIFIED_COMPLETE', evidence_id=$2, ${awake} WHERE id=$1`,
        [row.id, task.evidence]);
      await log(tx, row, "verified", { taskId: row.acceptance_task_id, evidenceId: task.evidence });
      await emit(tx, row.tenant_id, "objective.verified", row.id, { taskId: row.acceptance_task_id, evidenceId: task.evidence });
    }
  });
}


/** The existing model transport can propose a graph for an owner-authorized model objective. */
export async function planWithModel(db: Db, registry: CapabilityRegistry, runtimes: RuntimeRegistry, embedder: Embedder | null,
  signal?: AbortSignal) {
  signal?.throwIfAborted();
  const claimed = await withTransaction(db, async (tx) => {
    const row = (await tx.query<Objective>(
      `SELECT * FROM agent_objectives WHERE planner_mode IN ('model','hermes') AND stage IN ('RECEIVED','REPLANNING')
       AND (model_retry_at IS NULL OR model_retry_at<=statement_timestamp()) AND claims<$1 AND revision<$2
       AND (deadline IS NULL OR deadline>statement_timestamp())
       ORDER BY deadline NULLS LAST,created_at,id FOR UPDATE SKIP LOCKED LIMIT 1`, [MAX_CLAIMS, MAX_PLANS],
    )).rows[0];
    if (!row || !(await sponsorActive(tx, row))) return null;
    const lease = (await tx.query<Objective>(
      `UPDATE agent_objectives SET stage='PLANNING',claims=claims+1,lease_token=gen_random_uuid(),
       lease_until=clock_timestamp()+make_interval(secs=>$2),lease_principal_id=owner_id,${awake}
       WHERE id=$1 RETURNING *`, [row.id, LEASE_SECONDS],
    )).rows[0]!;
    await log(tx, lease, "managed_planning_claimed", { claim: lease.claims });
    return lease;
  });
  if (!claimed) return false;

  // This synthetic planning actor exists only inside the worker. The HTTP
  // route still requires an authenticated agent-bound runtime credential.
  const actor: Principal = { ...ownerFor(claimed), role: "operator", agentId: claimed.planner_id };
  const started = performance.now();
  try {
    const agent = await getAgent(db, actor, claimed.planner_id);
    if (!agent.enabled) throw forbidden();
    const identity = { tenantId: claimed.tenant_id, agentId: agent.id };
    const { runtime, model } = runtimes.resolve(claimed.planner_mode === "hermes" ? "hermes" : agent.runtime, agent.model, identity);
    if (runtime.atMostOnce) throw new OperationFailure({
      cause: "model_limitation", code: "PLANNER_RUNTIME_UNSUPPORTED", message: "The selected runtime does not support pure planning",
    });
    const [prior, history, retrieved] = await Promise.all([
      results(db, claimed, true),
      db.query(`SELECT event, detail FROM objective_events WHERE tenant_id=$1 AND objective_id=$2
                  AND event IN ('plan_accepted','hypothesis_check_finished','new_plan_needed') ORDER BY id`,
        [claimed.tenant_id, claimed.id]),
      recall(db, actor, agent.id, claimed.goal, { validAt: null, knownAt: null }, { embedder, limit: 8 }),
    ]);
    const context = assembleContext({ memories: retrieved.results.map(({ memory }) => ({
      id: memory.id, content: memory.content, source: memory.source, scope: memory.scope, validFrom: memory.valid_from,
    })) }, { tokenBudget: 1500 });
    const catalog = registry.list().filter(({ id }) => claimed.allowed_capabilities.includes(id));
    if (!catalog.length) throw new OperationFailure({
      cause: "tool_unavailable", code: "CAPABILITY_MISSING", message: "No permitted planning capabilities are installed on this worker", retryable: true,
    });
    const preceding = (await db.query(
      `SELECT detail->'failure' AS failure FROM objective_events WHERE tenant_id=$1 AND objective_id=$2
         AND event='managed_planning_failed' ORDER BY id DESC LIMIT 1`, [claimed.tenant_id, claimed.id],
    )).rows[0]?.failure;
    const deadline = AbortSignal.timeout(claimed.planner_mode === "hermes" ? 75_000 : 30_000);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    bounded.throwIfAborted();
    if (!(await sponsorActive(db, claimed))) throw forbidden();
    const response = await runtime.execute({ model, identity, messages: [
      { role: "system", content: `You are ${agent.name}, Role: ${agent.role}. Style: ${agent.personality}.
${RESOURCEFULNESS_DIRECTIVE}
Propose a dependency-ordered plan as JSON with keys rationale and steps.
Each step has key, capability, objective, parameters, and optional dependsOn containing earlier step keys.
For a hypothesis, include hypothesis with statement, expected, and stepKey identifying the read-only test.
${objectivePlannerDirectives}
Give at most ${MAX_STEPS} steps. Return the JSON object without markdown or tool calls.` },
      { role: "user", content: JSON.stringify({ goal: claimed.goal, acceptance: { capability: claimed.acceptance.capability, objective: claimed.acceptance.objective },
        catalog, prior, preceding, history: history.rows, memory: context.text }) },
    ] }, bounded);
    bounded.throwIfAborted();
    await log(db, claimed, "managed_runtime_returned", { requestedModel: model, actualModel: response.actualModel });
    if (response.text.length > 32000) throw badRequest("Planner response exceeded the plan budget");
    let raw: unknown;
    // Some completion runtimes wrap a single JSON object in a Markdown fence.
    const payload = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(response.text.trim())?.[1] ?? response.text;
    try { raw = JSON.parse(payload); } catch {
      throw new OperationFailure({ cause: "technical", classification: "incorrect_capability_assumption",
        code: "PLAN_FORMAT_INVALID", message: "The planner did not return the required JSON plan" });
    }
    await submitObjectivePlan(db, registry, actor, claimed.id, { ...object(raw), leaseToken: claimed.lease_token });
    await log(db, claimed, "managed_plan_returned", { runtime: runtime.id, requestedModel: model, actualModel: response.actualModel,
      usage: response.usage ?? null, elapsedMs: Math.round(performance.now() - started), injectedMemories: context.injected });
  } catch (error) {
    const failure = classifyFailure(error);
    await withTransaction(db, async (tx) => {
      const live = (await tx.query<Objective>(
        `SELECT * FROM agent_objectives WHERE id=$1 AND stage='PLANNING' AND lease_token=$2
          AND lease_until>clock_timestamp() FOR UPDATE`, [claimed.id, claimed.lease_token],
      )).rows[0];
      if (!live) return;
      const stage = planningFailureStage(live, failure);
      await move(tx, live, stage, "managed_planning_failed", { failure, claim: live.claims });
      if (stage === "REPLANNING") await tx.query(
        "UPDATE agent_objectives SET model_retry_at=clock_timestamp()+interval '15 seconds' WHERE id=$1", [live.id],
      );
    });
  }
  return true;
}

function planningFailureStage(row: Objective, error: Failure) {
  const failure = describeFailure(error);
  return failure.classification === "authorization_restriction" && failure.code !== "PROVIDER_DENIED" ? "AWAITING_AUTHORIZATION"
    : !failure.recoverable || row.claims >= MAX_CLAIMS ? "BLOCKED" : "REPLANNING";
}

const externalFailures: Record<string, Failure> = {
  PROVIDER_REFUSAL: { cause: "security", code: "PROVIDER_REFUSAL", message: "The planning client reported a provider restriction" },
  CLIENT_AUTH_FAILURE: { cause: "authorization", classification: "missing_credentials", code: "CLIENT_AUTH_FAILURE", message: "The planning client reported a credential failure" },
  CLIENT_PERMISSION_FAILURE: { cause: "security", code: "CLIENT_PERMISSION_FAILURE", message: "The planning client reported a security restriction" },
  CLIENT_UNAVAILABLE: { cause: "tool_unavailable", code: "CLIENT_UNAVAILABLE", message: "The planning client is unavailable" },
  CLIENT_EXECUTION_FAILURE: { cause: "technical", code: "CLIENT_EXECUTION_FAILURE", message: "The planning client ended with an operational error" },
  CLIENT_NO_PLAN: { cause: "technical", code: "CLIENT_NO_PLAN", message: "The planning client exited without committing a plan" },
  CLIENT_TIMEOUT: { cause: "technical", code: "CLIENT_TIMEOUT", message: "The planning client timed out", retryable: true },
  CLIENT_INTENT_UNCLEAR: { cause: "insufficient_context", classification: "misunderstood_intent", code: "CLIENT_INTENT_UNCLEAR", message: "The planner requested clarification of the intended outcome" },
};

export async function reportObjectiveFailure(db: Db, principal: Principal, id: string, body: Record<string, unknown>) {
  requirePlanner(principal);
  const code = text(body.code, "code", 40);
  if (!Object.hasOwn(externalFailures, code)) throw badRequest("Unknown planning failure code");
  const failure = describeFailure(externalFailures[code]!);
  return withTransaction(db, async (tx) => {
    const row = await fenced(tx, principal, id, body.leaseToken);
    if (row.planner_mode !== "external") throw forbidden();
    const stage = planningFailureStage(row, failure);
    await move(tx, row, stage, "external_planning_failed", { failure, client: row.planning_client ?? "mcp", claim: row.claims });
    if (stage === "REPLANNING") await tx.query(
      "UPDATE agent_objectives SET model_retry_at=clock_timestamp()+interval '15 seconds' WHERE id=$1", [id],
    );
    return { stage, failure };
  });
}
