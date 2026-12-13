import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission, requireTenantWide } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { object, text, uuid } from "../validate.ts";
import { insertMemory, trustOfRole } from "./store.ts";
import { scanSensitive } from "./guards.ts";
import { clip, sha256 } from "./text.ts";

/**
 * Evidence-linked procedural memory. A procedure is proposed by an agent or
 * operator and becomes usable only when the owner approves it. Every proposal
 * must cite original executions; each is re-verified against the stored
 * independent evidence at proposal and at approval (original execution-trace
 * verification). Approved procedures become protected procedural memories and
 * accumulate usage outcomes; organization scope is how they are shared.
 */

const strings = (value: unknown, label: string, max = 20): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max || !value.every((v) => typeof v === "string" && v.length >= 1 && v.length <= 500)) {
    throw badRequest(`${label} must be an array of up to ${max} strings`);
  }
  return value as string[];
};

interface EvidenceTrace { taskId: string; agentId: string; capability: string; approach: string; verifier: string; evidenceId: string; observedAt: Date }

export async function verifyTraces(q: Queryable, tenantId: string, taskIds: string[]): Promise<EvidenceTrace[]> {
  const { rows } = await q.query<EvidenceTrace>(
    `SELECT t.id AS "taskId", t.agent_id AS "agentId", t.input#>>'{operation,capability}' AS capability, e.approach, e.verifier,
            e.id AS "evidenceId", e.observed_at AS "observedAt"
       FROM tasks t JOIN operation_evidence e ON e.task_id = t.id AND e.id = t.verified_evidence_id
      WHERE t.tenant_id = $1 AND t.id = ANY($2::uuid[]) AND t.kind = 'operation' AND t.status = 'succeeded'
        AND t.operation_stage = 'VERIFIED_COMPLETE' AND e.verifier <> e.approach`,
    [tenantId, taskIds],
  );
  if (rows.length !== new Set(taskIds).size) {
    const found = new Set(rows.map((r) => r.taskId));
    throw new AppError(422, "EVIDENCE_NOT_VERIFIED", "Every cited execution must be independently verified", { unverified: taskIds.filter((id) => !found.has(id)) });
  }
  return rows;
}

/**
 * Content address of a procedure revision. Adapted from the Craft Sharing
 * Protocol's pinned revisions: the digest covers every field that defines
 * the procedure, so an approval or an injection names one exact revision.
 */
export function revisionDigest(p: {
  procedure_key: string; version: number; objective: string; preconditions: unknown; applicability: unknown; strategy: string;
  evidence_task_ids: string[]; failure_modes: unknown; verification_method: string; dependencies: unknown;
}): string {
  const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object" ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`
    : JSON.stringify(value);
  return "sha256:" + sha256(canonical({
    procedure_key: p.procedure_key, version: p.version, objective: p.objective, preconditions: p.preconditions, applicability: p.applicability,
    strategy: p.strategy, evidence_task_ids: [...p.evidence_task_ids].sort(), failure_modes: p.failure_modes,
    verification_method: p.verification_method, dependencies: p.dependencies,
  }));
}

export async function proposeProcedure(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>) {
  requirePermission(principal, "write");
  if (principal.agentId && principal.agentId !== agentId) throw forbidden();
  const key = text(body.procedureKey, "procedureKey", 120).toLowerCase();
  if (!/^[a-z0-9][a-z0-9._:-]{0,119}$/.test(key)) throw badRequest("Invalid procedureKey");
  const evidence = strings(body.evidenceTaskIds, "evidenceTaskIds").map((id) => uuid(id, "evidence task id"));
  if (!evidence.length) throw badRequest("A procedure requires at least one original verified execution");
  const scope = body.scope === "organization" ? "organization" : "agent";
  const applicability = object(body.applicability ?? {});
  const fields = {
    objective: text(body.objective, "objective", 1000),
    strategy: text(body.strategy, "strategy"),
    verificationMethod: text(body.verificationMethod, "verificationMethod", 1000),
    preconditions: strings(body.preconditions, "preconditions"),
    failureModes: strings(body.failureModes, "failureModes"),
    dependencies: strings(body.dependencies, "dependencies"),
  };
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    const traces = await verifyTraces(tx, principal.tenantId, evidence);
    if (principal.agentId && traces.some((t) => t.agentId !== agentId)) throw forbidden();
    const capabilities = [...new Set(traces.map((t) => t.capability))];
    if (applicability.capability === undefined && capabilities.length === 1) applicability.capability = capabilities[0];
    if (typeof applicability.capability === "string" && !capabilities.includes(applicability.capability)) {
      throw badRequest("applicability.capability must match the cited executions");
    }
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`procedure:${principal.tenantId}:${agentId}:${key}`]);
    const prior = (await tx.query<{ id: string; version: number }>(
      "SELECT id, version FROM procedures WHERE tenant_id = $1 AND agent_id = $2 AND procedure_key = $3 ORDER BY version DESC LIMIT 1",
      [principal.tenantId, agentId, key])).rows[0];
    const version = (prior?.version ?? 0) + 1;
    const digest = revisionDigest({ procedure_key: key, version, objective: fields.objective, preconditions: fields.preconditions, applicability,
      strategy: fields.strategy, evidence_task_ids: evidence, failure_modes: fields.failureModes, verification_method: fields.verificationMethod,
      dependencies: fields.dependencies });
    const { rows } = await tx.query(
      `INSERT INTO procedures (tenant_id, agent_id, procedure_key, version, scope, status, objective, preconditions, applicability, strategy,
         evidence_task_ids, failure_modes, verification_method, dependencies, proposed_by, owner_principal, predecessor_id, revision_digest)
       VALUES ($1, $2, $3, $4, $5, 'proposed', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
      [principal.tenantId, agentId, key, version, scope, fields.objective, JSON.stringify(fields.preconditions), JSON.stringify(applicability),
        fields.strategy, evidence, JSON.stringify(fields.failureModes), fields.verificationMethod, JSON.stringify(fields.dependencies),
        principal.principalId, principal.agentId ? null : principal.principalId, prior?.id ?? null, digest],
    );
    await emit(tx, principal.tenantId, "procedure.proposed", rows[0].id, { agentId, procedureKey: key, version: rows[0].version, by: principal.principalId });
    return { ...rows[0], traces };
  });
}

export async function decideProcedure(db: Db, principal: Principal, procedureId: string, body: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const decision = body.decision;
  if (decision !== "approve" && decision !== "reject" && decision !== "retire") throw badRequest("decision must be approve, reject or retire");
  return withTransaction(db, async (tx) => {
    const p = (await tx.query("SELECT * FROM procedures WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [principal.tenantId, procedureId])).rows[0];
    if (!p) throw notFound("Procedure");
    if (decision === "retire") {
      const { rows } = await tx.query("UPDATE procedures SET status = 'retired', decided_at = clock_timestamp() WHERE id = $1 RETURNING *", [p.id]);
      return rows[0];
    }
    if (p.status !== "proposed") throw conflict(`Procedure is ${p.status}`);
    if (decision === "reject") {
      const { rows } = await tx.query("UPDATE procedures SET status = 'rejected', decided_at = clock_timestamp() WHERE id = $1 RETURNING *", [p.id]);
      return rows[0];
    }
    // The owner approves one exact revision. A stored row that no longer matches its digest is refused.
    // Revisions proposed before migration 019 have no stored digest: pin the current content now.
    if (p.revision_digest === null) {
      p.revision_digest = revisionDigest(p);
      await tx.query("UPDATE procedures SET revision_digest = $2 WHERE id = $1", [p.id, p.revision_digest]);
    }
    if (revisionDigest(p) !== p.revision_digest) throw conflict("Procedure content does not match its revision digest");
    if (body.revisionDigest !== undefined && body.revisionDigest !== p.revision_digest) {
      throw conflict("The approved revision digest does not match this procedure revision");
    }
    const traces = await verifyTraces(tx, principal.tenantId, p.evidence_task_ids);
    const failureModes = (p.failure_modes as string[]).length ? ` Known failure modes: ${(p.failure_modes as string[]).join("; ")}.` : "";
    const memory = await insertMemory(tx, {
      tenantId: principal.tenantId, agentId: p.agent_id, scope: p.scope, kind: "procedural", epistemic: "verified_fact", originTrust: trustOfRole(principal.role, false),
      derivation: "lesson", importance: 0.85, verifiedTaskId: traces[0]!.taskId, recordedBy: principal.principalId, source: `procedure:${p.procedure_key}@${p.version}#${p.revision_digest}`,
      reason: "Approved evidence-linked procedure",
      content: clip(`Procedure ${p.procedure_key} v${p.version} (${p.applicability.capability ?? "general"}): ${p.objective}. Strategy: ${p.strategy}. Verify by: ${p.verification_method}.${failureModes}`, 3900),
    });
    await tx.query(
      `UPDATE procedures SET status = 'retired', decided_at = clock_timestamp()
        WHERE tenant_id = $1 AND agent_id = $2 AND procedure_key = $3 AND status = 'approved' AND id <> $4`,
      [principal.tenantId, p.agent_id, p.procedure_key, p.id]);
    const { rows } = await tx.query(
      "UPDATE procedures SET status = 'approved', approved_by = $2, memory_id = $3, decided_at = clock_timestamp() WHERE id = $1 RETURNING *",
      [p.id, principal.principalId, memory.id]);
    await emit(tx, principal.tenantId, "procedure.approved", p.id, { agentId: p.agent_id, procedureKey: p.procedure_key, version: p.version, memoryId: memory.id });
    return { ...rows[0], traces };
  });
}

export async function listProcedures(db: Db, principal: Principal, agentId: string) {
  await getAgent(db, principal, agentId);
  const { rows } = await db.query(
    `SELECT p.*, (SELECT count(*)::int FROM procedure_outcomes o WHERE o.procedure_id = p.id) AS applicable_runs,
            (SELECT count(*)::int FROM procedure_outcomes o WHERE o.procedure_id = p.id AND o.success) AS verified_runs
       FROM procedures p WHERE p.tenant_id = $1 AND (p.agent_id = $2 OR (p.scope = 'organization' AND p.status = 'approved'))
      ORDER BY p.procedure_key, p.version DESC LIMIT 200`, [principal.tenantId, agentId]);
  return rows;
}

/** Portable, revision-addressed projection for a reviewed store or repository. */
export async function exportProcedure(db: Db, principal: Principal, agentId: string, procedureId: string) {
  await getAgent(db, principal, agentId);
  const procedure = (await db.query(
    `SELECT p.procedure_key,p.version,p.objective,p.preconditions,p.applicability,p.strategy,p.verification_method,
            p.dependencies,p.failure_modes,p.evidence_task_ids
       FROM procedures p JOIN memory_versions m ON m.tenant_id=p.tenant_id AND m.id=p.memory_id
       LEFT JOIN memory_state s ON s.tenant_id=m.tenant_id AND s.logical_id=m.logical_id
       WHERE p.tenant_id=$1 AND p.id=$2 AND (p.agent_id=$3 OR p.scope='organization')
         AND p.status='approved' AND m.erased_at IS NULL AND s.archived_at IS NULL AND s.quarantined_at IS NULL`,
    [principal.tenantId, procedureId, agentId])).rows[0];
  if (!procedure) throw notFound("Approved procedure");
  const { evidence_task_ids, ...revision } = procedure;
  const traces = await verifyTraces(db, principal.tenantId, evidence_task_ids);
  const content = JSON.stringify({ ...revision, evidence: traces
    .sort((a, b) => a.evidenceId.localeCompare(b.evidenceId))
    .map(({ evidenceId, capability, approach, verifier }) => ({ evidenceId, capability, approach, verifier })) });
  if (scanSensitive(content).findings.length) throw conflict("Review sensitive content before exporting this procedure");
  return { format: "avraxe-procedure-v1", revision: `sha256:${sha256(content)}`, content };
}

/**
 * Memory-value measurement. For each approved procedure: verified success,
 * attempts and duration of applicable runs before approval versus after.
 * For memories: credited outcomes and explicit feedback, with retrieval counts
 * shown separately because frequent retrieval is not evidence of value.
 */
export async function valueReport(db: Db, principal: Principal, agentId: string) {
  await getAgent(db, principal, agentId);
  const procedures = (await db.query(
    `SELECT p.id, p.procedure_key, p.version, p.applicability->>'capability' AS capability, p.decided_at,
            b.runs AS before_runs, b.success_rate AS before_success_rate, b.mean_attempts AS before_mean_attempts, b.mean_ms AS before_mean_ms,
            a.runs AS after_runs, a.success_rate AS after_success_rate, a.mean_attempts AS after_mean_attempts, a.mean_ms AS after_mean_ms
       FROM procedures p
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS runs, avg((t.operation_stage = 'VERIFIED_COMPLETE')::int)::float8 AS success_rate,
                avg(t.attempts)::float8 AS mean_attempts, avg(extract(epoch FROM t.finished_at - t.created_at) * 1000)::float8 AS mean_ms
           FROM tasks t WHERE t.tenant_id = p.tenant_id AND t.kind = 'operation' AND t.finished_at IS NOT NULL
            AND t.input#>>'{operation,capability}' = p.applicability->>'capability'
            AND (p.scope = 'organization' OR t.agent_id = p.agent_id)
            AND t.finished_at < p.decided_at AND t.finished_at > p.decided_at - interval '90 days') b ON true
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS runs, avg(o.success::int)::float8 AS success_rate, avg(o.attempts)::float8 AS mean_attempts, avg(o.duration_ms)::float8 AS mean_ms
           FROM procedure_outcomes o WHERE o.procedure_id = p.id) a ON true
      WHERE p.tenant_id = $1 AND p.agent_id = $2 AND p.status IN ('approved', 'retired') AND p.approved_by IS NOT NULL
      ORDER BY p.decided_at DESC LIMIT 100`, [principal.tenantId, agentId])).rows.map((r) => ({
    ...r,
    measurable: (r.before_runs ?? 0) >= 3 && (r.after_runs ?? 0) >= 3,
    successDelta: r.before_success_rate != null && r.after_success_rate != null ? r.after_success_rate - r.before_success_rate : null,
  }));
  const memories = (await db.query(
    `SELECT s.logical_id, left(m.content, 160) AS content, m.kind, m.epistemic, s.access_count AS retrievals, s.injected_count, s.success_count, s.failure_count,
            s.useful_count, s.harmful_count, s.strength,
            (s.success_count + 2 * s.useful_count + 1.0) / (s.success_count + s.failure_count + 2 * (s.useful_count + s.harmful_count) + 2.0) AS value_score
       FROM memory_state s JOIN memory_versions m ON m.tenant_id = s.tenant_id AND m.logical_id = s.logical_id AND m.recorded_to IS NULL AND m.erased_at IS NULL
      WHERE s.tenant_id = $1 AND s.agent_id = $2 AND (s.injected_count > 0 OR s.useful_count > 0 OR s.harmful_count > 0)
      ORDER BY value_score DESC, s.injected_count DESC LIMIT 100`, [principal.tenantId, agentId])).rows;
  // Model usage for context. It is not attributed to any memory or procedure.
  const usage = (await db.query(
    `SELECT count(*)::int AS model_calls, count(input_tokens)::int AS calls_with_usage,
            coalesce(sum(input_tokens), 0)::bigint AS input_tokens, coalesce(sum(output_tokens), 0)::bigint AS output_tokens
       FROM tasks WHERE tenant_id = $1 AND agent_id = $2 AND kind = 'chat' AND status = 'succeeded' AND finished_at > clock_timestamp() - interval '30 days'`,
    [principal.tenantId, agentId])).rows[0];
  return { procedures, memories, usage30d: usage, note: "measurable requires at least three applicable runs before and after approval; value_score uses credited outcomes and feedback, not retrieval counts" };
}

/** Explicit usefulness feedback on a memory, optionally tied to the task it informed. */
export async function memoryFeedback(db: Db, principal: Principal, agentId: string, memoryId: string, body: Record<string, unknown>) {
  requirePermission(principal, "write");
  if (typeof body.useful !== "boolean") throw badRequest("useful must be a boolean");
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    const m = (await tx.query<{ logical_id: string; agent_id: string }>(
      "SELECT logical_id, agent_id FROM memory_versions WHERE tenant_id = $1 AND id = $2 AND (agent_id = $3 OR scope = 'organization') AND erased_at IS NULL",
      [principal.tenantId, memoryId, agentId])).rows[0];
    if (!m) throw notFound("Memory");
    await tx.query("INSERT INTO memory_state (tenant_id, logical_id, agent_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [principal.tenantId, m.logical_id, m.agent_id]);
    const { rows } = await tx.query(
      `UPDATE memory_state SET useful_count = useful_count + $3::int, harmful_count = harmful_count + (1 - $3::int),
         strength = CASE WHEN $3 = 1 THEN least(2, strength + 0.2) ELSE greatest(0, strength - 0.3) END, updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND logical_id = $2 RETURNING logical_id, useful_count, harmful_count, strength`,
      [principal.tenantId, m.logical_id, body.useful ? 1 : 0]);
    return rows[0];
  });
}
