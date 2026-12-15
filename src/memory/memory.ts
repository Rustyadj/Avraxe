import { createHash } from "node:crypto";
import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { instant, object, optionalText, text } from "../validate.ts";
import { assertNotErased, ensureState, trustOfRole } from "../cognition/store.ts";

/** Epistemic statuses a client may assert. Verified facts come only from verified executions. */
const CLIENT_EPISTEMIC = ["observation", "claim", "belief", "hypothesis", "experience", "instruction"];

const KINDS = ["episodic", "semantic", "procedural", "working", "preference", "failure"] as const;
type MemoryKind = typeof KINDS[number];
type MemoryScope = "agent" | "organization";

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
  kind: MemoryKind;
  scope: MemoryScope;
  confidence: number | null;
  importance: number | null;
  fact_key: string | null;
  relation_subject: string | null;
  relation_predicate: string | null;
  relation_object: string | null;
  experience_id: string | null;
}

export const MEMORY_COLUMNS =
  "id, logical_id, agent_id, content, source, reason, valid_from, valid_to, recorded_from, recorded_to, predecessor_id, recorded_by, kind, scope, confidence, importance, fact_key, relation_subject, relation_predicate, relation_object, experience_id";

// Recorded time comes from the database clock, truncated to milliseconds so a
// timestamp a client received in JSON addresses exactly the same instant.
const NOW_MS = "date_trunc('milliseconds', clock_timestamp())";

function score(value: unknown, label: string): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw badRequest(`${label} must be a number from 0 to 1`);
  }
  return value;
}

export function entityKey(value: unknown, label = "entity"): string {
  const key = text(value, label, 100).normalize("NFKC").toLowerCase().replace(/\s+/g, "-");
  if (!/^[a-z0-9][a-z0-9._:-]{0,99}$/.test(key)) throw badRequest(`Invalid ${label} key`);
  return key;
}

async function lockMemoryKey(q: Queryable, parts: (string | null)[]): Promise<void> {
  await q.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(parts)]);
}

export async function observe(
  db: Db, principal: Principal, agentId: string, body: Record<string, unknown>, experienceId: string | null = null,
  authorizeWrite?: (q: Queryable) => Promise<void>,
  /** An owner-issued agent identity sharing a finding with the organization (gateway remember only). */
  agentShare = false,
): Promise<MemoryVersion> {
  requirePermission(principal, "write");
  const content = text(body.content, "Content");
  const source = text(body.source, "Source", 500);
  const validFrom = instant(body.validFrom, "validFrom");
  const validTo = instant(body.validTo, "validTo");
  const kind = body.kind === undefined ? "semantic" : body.kind as MemoryKind;
  if (!KINDS.includes(kind)) throw badRequest("Invalid memory kind");
  const scope = body.scope === undefined ? "agent" : body.scope;
  if (scope !== "agent" && scope !== "organization") throw badRequest("Invalid memory scope");
  // Organization memory is published by owners. The one exception: an agent identity the owner issued
  // (agent-bound operator, e.g. a connected Hermes agent) sharing through the gateway; its entries
  // keep agent-level trust and provenance.
  if (scope === "organization" && !(agentShare && principal.agentId && principal.role === "operator")) requirePermission(principal, "admin");
  const confidence = score(body.confidence, "confidence");
  const importance = score(body.importance, "importance");
  const relation = body.relationship === undefined ? null : object(body.relationship);
  const subject = relation ? entityKey(relation.subject, "subject") : null;
  const predicate = relation ? entityKey(relation.predicate, "predicate") : null;
  const target = relation ? entityKey(relation.object, "object") : null;
  const suppliedFactKey = optionalText(body.factKey, "factKey", 200);
  if (suppliedFactKey?.startsWith("relation:") || (relation && suppliedFactKey)) {
    throw badRequest("Relationship fact keys are generated from the subject and predicate");
  }
  const factKey = relation
    ? "relation:" + createHash("sha256").update(JSON.stringify([subject, predicate])).digest("hex")
    : suppliedFactKey;
  const requestKey = optionalText(body.idempotencyKey, "idempotencyKey", 200);
  const originTrust = trustOfRole(principal.role, Boolean(principal.agentId));
  const epistemic = body.epistemic === undefined ? (experienceId ? "experience" : "observation") : body.epistemic;
  if (typeof epistemic !== "string" || !CLIENT_EPISTEMIC.includes(epistemic)) throw badRequest("Invalid epistemic status");
  if (epistemic === "instruction" && originTrust !== "owner") throw forbidden();
  const projectKey = optionalText(body.projectKey, "projectKey", 200);
  if (projectKey !== null && !/^[a-z0-9][a-z0-9._/:-]{0,199}$/.test(projectKey)) throw badRequest("Invalid projectKey");
  const fingerprint = createHash("sha256").update(JSON.stringify([
    content, source, validFrom, validTo, kind, scope, confidence, importance, factKey, target, experienceId,
    ...(epistemic !== "observation" && epistemic !== "experience" ? [epistemic] : []), ...(projectKey ? [projectKey] : []),
  ])).digest("hex");
  const { tenantId, principalId } = principal;

  return withTransaction(db, async (tx) => {
    await authorizeWrite?.(tx);
    await getAgent(tx, principal, agentId);
    if (requestKey) {
      await lockMemoryKey(tx, ["observation", tenantId, agentId, principalId, requestKey]);
      const existing = await tx.query<{ fingerprint: string; memory_id: string }>(
        `SELECT fingerprint, memory_id FROM memory_observation_requests
          WHERE tenant_id = $1 AND agent_id = $2 AND principal_id = $3 AND request_key = $4`,
        [tenantId, agentId, principalId, requestKey],
      );
      const request = existing.rows[0];
      if (request) {
        if (request.fingerprint !== fingerprint) throw conflict("idempotencyKey was already used for a different observation");
        return (await tx.query<MemoryVersion>(
          `SELECT ${MEMORY_COLUMNS} FROM memory_versions WHERE tenant_id = $1 AND id = $2`,
          [tenantId, request.memory_id],
        )).rows[0]!;
      }
    }

    await assertNotErased(tx, tenantId, content, factKey);
    const namespace = scope === "organization" ? tenantId : agentId;
    if (factKey) await lockMemoryKey(tx, ["fact", tenantId, namespace, factKey]);
    const stamp = (await tx.query<{ stamp: Date }>(`SELECT ${NOW_MS} AS stamp`)).rows[0]!.stamp;
    const from = validFrom ?? stamp;
    const to = validTo ?? (kind === "working" ? new Date(from.getTime() + 86_400_000) : null);
    if (to && (!Number.isFinite(to.getTime()) || to <= from)) throw badRequest("validTo must be after validFrom");

    let row: MemoryVersion | undefined;
    if (factKey) {
      const existing = await tx.query<MemoryVersion>(
        `SELECT ${MEMORY_COLUMNS} FROM memory_versions
          WHERE tenant_id = $1 AND fact_namespace = $2 AND fact_key = $3 AND recorded_to IS NULL
            AND tstzrange(valid_from, valid_to) && tstzrange($4, $5)
          ORDER BY valid_from, id`,
        [tenantId, namespace, factKey, from, to],
      );
      const match = existing.rows[0];
      if (match) {
        const conflicting = existing.rows.find((prior) => relation ? prior.relation_object !== target : prior.content !== content);
        if (conflicting) {
          throw new AppError(409, "MEMORY_CONTRADICTION", "This fact has a different value during the requested interval", {
            memoryId: conflicting.id, logicalId: conflicting.logical_id, agentId: conflicting.agent_id, factKey,
          });
        }
        const covered = (!validFrom || match.valid_from <= from) &&
          (match.valid_to === null || (to !== null && match.valid_to >= to));
        if (existing.rows.length !== 1 || !covered || match.kind !== kind) {
          throw conflict("The observation overlaps an existing fact without matching its validity or kind");
        }
        row = match;
      }
    }
    if (!row) {
      const id = crypto.randomUUID();
      row = (await tx.query<MemoryVersion>(
        `INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason, valid_from, valid_to,
          recorded_from, recorded_by, kind, scope, confidence, importance, fact_key, relation_subject, relation_predicate, relation_object, experience_id,
          epistemic, origin_trust, project_key)
         VALUES ($1, $1, $2, $3, $4, $5, 'Observation', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         RETURNING ${MEMORY_COLUMNS}`,
        [id, tenantId, agentId, content, source, from, to, stamp, principalId, kind, scope, confidence, importance, factKey, subject, predicate, target, experienceId,
          epistemic, originTrust, projectKey],
      )).rows[0]!;
      await ensureState(tx, tenantId, agentId, row.logical_id, importance);
      await emit(tx, tenantId, "memory.observed", row.id, { agentId, logicalId: row.logical_id, by: principalId, scope, kind, factKey, experienceId });
    } else if (row.recorded_by !== principalId || row.source !== source || row.confidence !== confidence || (experienceId !== null && row.experience_id !== experienceId)) {
      // Corroboration remains distinct evidence even when the fact itself is consolidated.
      await emit(tx, tenantId, "memory.corroborated", row.id, { agentId, by: principalId, source, confidence, experienceId });
    }
    if (requestKey) {
      await tx.query(
        `INSERT INTO memory_observation_requests (tenant_id, agent_id, principal_id, request_key, fingerprint, memory_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [tenantId, agentId, principalId, requestKey, fingerprint, row.id],
      );
    }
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
    await assertNotErased(tx, principal.tenantId, content);
    const scope = (await tx.query<{ fact_key: string | null; fact_namespace: string }>(
      "SELECT fact_key, fact_namespace FROM memory_versions WHERE id = $1 AND tenant_id = $2 AND agent_id = $3",
      [memoryId, principal.tenantId, agentId],
    )).rows[0];
    if (scope?.fact_key) await lockMemoryKey(tx, ["fact", principal.tenantId, scope.fact_namespace, scope.fact_key]);
    const { rows } = await tx.query<MemoryVersion & { stamp: Date }>(
      `SELECT ${MEMORY_COLUMNS}, greatest(${NOW_MS}, recorded_from + interval '1 millisecond') AS stamp
         FROM memory_versions
        WHERE id = $1 AND tenant_id = $2 AND agent_id = $3 AND recorded_to IS NULL
        FOR UPDATE`,
      [memoryId, principal.tenantId, agentId],
    );
    const old = rows[0];
    if (!old) throw notFound("Current memory version");
    if (old.scope === "organization") requirePermission(principal, "admin");
    if (principal.agentId && old.recorded_by !== principal.principalId) throw forbidden();
    const confidence = body.confidence === undefined ? old.confidence : score(body.confidence, "confidence");
    const importance = body.importance === undefined ? old.importance : score(body.importance, "importance");
    if (body.relationshipObject !== undefined && !old.relation_subject) throw badRequest("The fact is not a relationship");
    const target = body.relationshipObject === undefined ? old.relation_object : entityKey(body.relationshipObject, "object");
    const from = effective ?? old.valid_from;
    if (from < old.valid_from || (old.valid_to !== null && from >= old.valid_to)) {
      throw new AppError(422, "OUTSIDE_VALIDITY", "Correction outside current validity interval");
    }
    await tx.query("UPDATE memory_versions SET recorded_to = $1 WHERE id = $2", [old.stamp, old.id]);
    const insert = (content: string, source: string, reason: string, validFrom: Date, validTo: Date | null,
      recordedBy: string | null, confidence: number | null, importance: number | null, target: string | null) =>
      tx.query<MemoryVersion>(
        `INSERT INTO memory_versions (logical_id, tenant_id, agent_id, content, source, reason, valid_from, valid_to, recorded_from, predecessor_id,
          recorded_by, kind, scope, confidence, importance, fact_key, relation_subject, relation_predicate, relation_object, experience_id,
          epistemic, origin_trust, derivation, project_key, verified_task_id)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
           $21, $22, derivation, project_key, $23 FROM memory_versions WHERE id = $10
         RETURNING ${MEMORY_COLUMNS}`,
        [old.logical_id, principal.tenantId, agentId, content, source, reason, validFrom, validTo, old.stamp,
          old.id, recordedBy, old.kind, old.scope, confidence, importance, old.fact_key, old.relation_subject, old.relation_predicate, target, old.experience_id,
          ...cognitive],
      );
    const prior = (await tx.query<{ epistemic: string; origin_trust: string; verified_task_id: string | null }>(
      "SELECT epistemic, origin_trust, verified_task_id FROM memory_versions WHERE id = $1", [old.id])).rows[0]!;
    let cognitive: (string | null)[] = [prior.epistemic, prior.origin_trust, prior.verified_task_id];
    if (from > old.valid_from) await insert(old.content, old.source, old.reason, old.valid_from, from, old.recorded_by, old.confidence, old.importance, old.relation_object);
    // The successor is a new claim by the corrector: earlier evidence and authority do not carry over to new content.
    const trust = trustOfRole(principal.role, Boolean(principal.agentId));
    const kept = prior.epistemic === "instruction" ? (trust === "owner" ? "instruction" : "claim")
      : prior.epistemic === "verified_fact" ? "claim" : prior.epistemic;
    cognitive = [kept, trust, null];
    const next = (await insert(content, source, reason, from, old.valid_to, principal.principalId, confidence, importance, target)).rows[0]!;
    await emit(tx, principal.tenantId, "memory.corrected", next.id, { agentId, logicalId: old.logical_id, predecessorId: old.id, by: principal.principalId });
    return next;
  });
}

export interface TimePoint {
  validAt: Date | null;
  knownAt: Date | null;
}

/** Visible versions at independent instants on both clocks (null = now). */
export async function snapshot(
  q: Queryable, principal: Principal, agentId: string, at: TimePoint,
  options: { priorValidity?: boolean; relationshipEntity?: string | null } = {},
): Promise<MemoryVersion[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<MemoryVersion>(
    `SELECT ${MEMORY_COLUMNS} FROM memory_versions, (SELECT coalesce($3, clock_timestamp()) AS v, coalesce($4, clock_timestamp()) AS k) t
      WHERE tenant_id = $1 AND (agent_id = $2 OR scope = 'organization') AND erased_at IS NULL
        AND valid_from <= t.v AND (
          (NOT $5::boolean AND (valid_to IS NULL OR valid_to > t.v))
          OR ($5::boolean AND valid_to <= t.v AND kind <> 'working')
        )
        AND recorded_from <= t.k AND (recorded_to IS NULL OR recorded_to > t.k)
        AND (NOT $6::boolean OR (
          relation_subject IS NOT NULL AND ($7::text IS NULL OR relation_subject = $7 OR relation_object = $7)
        ))
      ORDER BY recorded_from DESC, id LIMIT CASE WHEN $6::boolean THEN 1001 ELSE NULL END`,
    [principal.tenantId, agentId, at.validAt, at.knownAt, options.priorValidity ?? false,
      options.relationshipEntity !== undefined, options.relationshipEntity ?? null],
  );
  return rows;
}

export const HISTORY_LIMIT = 1000;

export async function history(q: Queryable, principal: Principal, agentId: string): Promise<MemoryVersion[]> {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<MemoryVersion>(
    `SELECT ${MEMORY_COLUMNS} FROM memory_versions WHERE tenant_id = $1 AND (agent_id = $2 OR scope = 'organization') AND erased_at IS NULL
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
  owner_attested: boolean;
  predicted_success: number | null;
}
const EXPERIENCE_COLUMNS = "id, agent_id, objective, outcome, success, evidence, recorded_by, created_at, owner_attested, predicted_success";

/** An outcome with caller-supplied evidence and authenticated provenance. */
export async function recordExperience(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>): Promise<Experience> {
  requirePermission(principal, "write");
  if (typeof body.success !== "boolean") throw new AppError(400, "BAD_REQUEST", "Success must be a boolean");
  const objective = text(body.objective, "Objective");
  const outcome = text(body.outcome, "Outcome");
  const evidence = text(body.evidence, "Evidence");
  const predictedSuccess = score(body.predictedSuccess, "predictedSuccess");
  const ownerAttested = principal.role === "owner";
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    const { rows } = await tx.query<Experience>(
      `INSERT INTO experiences (tenant_id, agent_id, objective, outcome, success, evidence, recorded_by, owner_attested, predicted_success)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${EXPERIENCE_COLUMNS}`,
      [principal.tenantId, agentId, objective, outcome, body.success, evidence, principal.principalId, ownerAttested, predictedSuccess],
    );
    const row = rows[0]!;
    await emit(tx, principal.tenantId, "experience.recorded", row.id, { agentId, success: row.success, by: principal.principalId, ownerAttested });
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

export async function experienceCalibration(q: Queryable, principal: Principal, agentId: string) {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<{
    sampleSize: number; meanForecast: number | null; observedSuccessRate: number | null; brierScore: number | null;
  }>(
    `SELECT count(*)::int AS "sampleSize", avg(predicted_success) AS "meanForecast",
            avg(success::int)::float8 AS "observedSuccessRate",
            avg(power(predicted_success - success::int, 2)) AS "brierScore"
       FROM experiences WHERE tenant_id = $1 AND agent_id = $2 AND owner_attested AND predicted_success IS NOT NULL`,
    [principal.tenantId, agentId],
  );
  return rows[0]!;
}

/** An owner can turn an attested failure or success into a searchable lesson or preference. */
export async function promoteExperience(
  db: Db, principal: Principal, agentId: string, experienceId: string, body: Record<string, unknown>,
): Promise<MemoryVersion> {
  requirePermission(principal, "admin");
  await getAgent(db, principal, agentId);
  const { rows } = await db.query<{ owner_attested: boolean }>(
    "SELECT owner_attested FROM experiences WHERE tenant_id = $1 AND agent_id = $2 AND id = $3",
    [principal.tenantId, agentId, experienceId],
  );
  if (!rows[0]) throw notFound("Experience");
  if (!rows[0].owner_attested) throw conflict("Only owner-attested experiences can be promoted");
  const kind = body.kind ?? "procedural";
  if (kind !== "procedural" && kind !== "semantic") throw badRequest("Promotions must be procedural or semantic");
  const key = `experience:${experienceId}:${kind}`;
  return observe(db, principal, agentId, {
    content: body.content, scope: body.scope, confidence: body.confidence, importance: body.importance,
    source: `experience:${experienceId}`, factKey: body.factKey ?? key, idempotencyKey: key, kind,
  }, experienceId);
}
