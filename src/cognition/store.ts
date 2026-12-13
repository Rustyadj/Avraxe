import type { Queryable } from "../db/pool.ts";
import { AppError } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import type { MemoryVersion } from "../memory/memory.ts";
import { contentHash, sha256 } from "./text.ts";

export type Epistemic = "observation" | "claim" | "verified_fact" | "belief" | "hypothesis" | "experience" | "instruction";
export type Trust = "owner" | "operator" | "agent" | "tool" | "external";
export type Derivation = "original" | "summary" | "consolidation" | "pattern" | "lesson" | "import";
export type CognitiveKind = "episodic" | "semantic" | "procedural" | "working" | "preference" | "failure";
export type DependencyRelation = "derived_from" | "summarizes" | "pattern_of" | "lesson_from" | "duplicate_of" | "supports" | "contradicts";

/** Relations whose derived memory carries source text: erasure must follow them. */
export const CONTENT_RELATIONS: DependencyRelation[] = ["derived_from", "summarizes", "pattern_of", "lesson_from"];

// Mirrors memory.ts MEMORY_COLUMNS (not imported: memory.ts depends on this module).
export const COGNITIVE_COLUMNS = "id, logical_id, agent_id, content, source, reason, valid_from, valid_to, recorded_from, recorded_to, predecessor_id, " +
  "recorded_by, kind, scope, confidence, importance, fact_key, relation_subject, relation_predicate, relation_object, experience_id, " +
  "epistemic, origin_trust, derivation, project_key, verified_task_id";

export interface CognitiveMemory extends MemoryVersion {
  epistemic: Epistemic;
  origin_trust: Trust;
  derivation: Derivation;
  project_key: string | null;
  verified_task_id: string | null;
}

export interface NewMemory {
  tenantId: string;
  agentId: string;
  content: string;
  source: string;
  kind: CognitiveKind;
  epistemic: Epistemic;
  originTrust: Trust;
  derivation?: Derivation;
  scope?: "agent" | "organization";
  confidence?: number | null;
  importance?: number | null;
  projectKey?: string | null;
  verifiedTaskId?: string | null;
  recordedBy?: string | null;
  validFrom?: Date | null;
  validTo?: Date | null;
  reason?: string;
  sources?: { id: string; relation: DependencyRelation }[];
}

export const trustOfRole = (role: string, bound: boolean): Trust =>
  bound ? "agent" : role === "owner" ? "owner" : role === "operator" ? "operator" : "agent";

/** True when erased content (or an erased fact key) matches. */
export async function isErased(q: Queryable, tenantId: string, content: string, factKey: string | null = null): Promise<boolean> {
  const { rows } = await q.query(
    `SELECT 1 FROM memory_erasures WHERE tenant_id = $1 AND (content_hashes @> ARRAY[$2]::text[] OR ($3::text IS NOT NULL AND fact_key_hash = $3)) LIMIT 1`,
    [tenantId, contentHash(content), factKey ? sha256(factKey) : null],
  );
  return rows.length > 0;
}

export async function assertNotErased(q: Queryable, tenantId: string, content: string, factKey: string | null = null) {
  if (await isErased(q, tenantId, content, factKey)) {
    throw new AppError(409, "MEMORY_ERASED", "This content was explicitly erased and cannot be recreated");
  }
}

export async function ensureState(q: Queryable, tenantId: string, agentId: string, logicalId: string, importance: number | null = null) {
  await q.query(
    `INSERT INTO memory_state (tenant_id, logical_id, agent_id, strength) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, logical_id) DO NOTHING`,
    [tenantId, logicalId, agentId, 0.5 + 0.5 * (importance ?? 0.5)],
  );
}

/** System write path used by ingestion and consolidation. Callers hold the transaction. */
export async function insertMemory(q: Queryable, m: NewMemory): Promise<CognitiveMemory> {
  await assertNotErased(q, m.tenantId, m.content);
  const id = crypto.randomUUID();
  const { rows } = await q.query<CognitiveMemory>(
    `INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason, valid_from, valid_to, recorded_from,
       recorded_by, kind, scope, confidence, importance, epistemic, origin_trust, derivation, project_key, verified_task_id)
     VALUES ($1, $1, $2, $3, $4, $5, $6, coalesce($7, date_trunc('milliseconds', clock_timestamp())),
       coalesce($8, CASE WHEN $10::text = 'working' THEN coalesce($7, clock_timestamp()) + interval '1 day' END),
       date_trunc('milliseconds', clock_timestamp()), $9, $10::memory_kind, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING ${COGNITIVE_COLUMNS}`,
    [id, m.tenantId, m.agentId, m.content, m.source.slice(0, 500), m.reason ?? "Ingested", m.validFrom ?? null, m.validTo ?? null,
      m.recordedBy ?? null, m.kind, m.scope ?? "agent", m.confidence ?? null, m.importance ?? null, m.epistemic, m.originTrust,
      m.derivation ?? "original", m.projectKey ?? null, m.verifiedTaskId ?? null],
  );
  const row = rows[0]!;
  for (const s of m.sources ?? []) {
    await q.query(
      `INSERT INTO memory_dependencies (tenant_id, derived_id, source_id, relation) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [m.tenantId, row.id, s.id, s.relation],
    );
  }
  await ensureState(q, m.tenantId, m.agentId, row.logical_id, m.importance ?? null);
  await emit(q, m.tenantId, "memory.observed", row.id, {
    agentId: m.agentId, logicalId: row.logical_id, kind: m.kind, scope: row.scope, epistemic: m.epistemic,
    derivation: row.derivation, by: m.recordedBy ?? null,
  });
  return row;
}

/** Strengthen a memory because new evidence repeated or used it. */
export async function reinforce(q: Queryable, tenantId: string, agentId: string, logicalId: string, amount = 0.15) {
  await ensureState(q, tenantId, agentId, logicalId);
  await q.query(
    `UPDATE memory_state SET reinforcement_count = reinforcement_count + 1, last_reinforced_at = clock_timestamp(),
       strength = least(2, strength + $3), updated_at = clock_timestamp()
     WHERE tenant_id = $1 AND logical_id = $2`,
    [tenantId, logicalId, amount],
  );
}

/** SQL fragment: the version is not archived, quarantined or erased. Expects memory_versions unaliased. */
export const ACTIVE_MEMORY = `memory_versions.erased_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM memory_state hidden WHERE hidden.tenant_id = memory_versions.tenant_id AND hidden.logical_id = memory_versions.logical_id
    AND (hidden.archived_at IS NOT NULL OR hidden.quarantined_at IS NOT NULL))`;
