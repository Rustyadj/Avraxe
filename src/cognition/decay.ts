import type { Queryable } from "../db/pool.ts";

/**
 * Intelligent decay. Strength combines importance-weighted recency, verified
 * usefulness, and graph topology. Frequency of retrieval alone counts little:
 * a memory earns strength by being injected into work that then succeeded or
 * by explicit useful feedback, and loses it through harmful feedback.
 * Archival is reversible and never applies to protected memories.
 */

export interface RetentionPolicy { halfLifeDays: number; minRetentionDays: number; archiveBelow: number }

export const DEFAULT_RETENTION: Record<string, RetentionPolicy> = {
  working: { halfLifeDays: 1, minRetentionDays: 1, archiveBelow: 0.3 },
  episodic: { halfLifeDays: 30, minRetentionDays: 14, archiveBelow: 0.15 },
  failure: { halfLifeDays: 120, minRetentionDays: 60, archiveBelow: 0.1 },
  semantic: { halfLifeDays: 180, minRetentionDays: 30, archiveBelow: 0.1 },
  preference: { halfLifeDays: 365, minRetentionDays: 90, archiveBelow: 0.05 },
  procedural: { halfLifeDays: 365, minRetentionDays: 90, archiveBelow: 0.05 },
};

export interface DecayInput {
  kind: string; epistemic: string; origin_trust: string; derivation: string; importance: number | null;
  recorded_from: Date; valid_to: Date | null; last_accessed_at: Date | null; last_reinforced_at: Date | null;
  access_count: number; injected_count: number; success_count: number; failure_count: number;
  useful_count: number; harmful_count: number; reinforcement_count: number; degree: number; procedure_refs: number;
}

/** Why a memory may never be archived by decay, or null. */
export function protection(m: DecayInput): string | null {
  if (m.epistemic === "instruction") return "owner instruction";
  if (m.kind === "preference" && (m.origin_trust === "owner" || m.origin_trust === "operator")) return "stated preference";
  if (m.procedure_refs > 0) return "approved procedure";
  if (m.kind === "procedural" && (m.epistemic === "verified_fact" || m.derivation === "lesson")) return "verified procedure";
  if (m.epistemic === "verified_fact" && (m.importance ?? 0) >= 0.7) return "important verified fact";
  if ((m.importance ?? 0) >= 0.8) return "high importance";
  if (m.derivation === "pattern" && m.kind === "failure") return "recurring-failure pattern";
  return null;
}

export function strength(m: DecayInput, now: number, policy: RetentionPolicy): number {
  const touched = Math.max(m.recorded_from.getTime(), m.last_accessed_at?.getTime() ?? 0, m.last_reinforced_at?.getTime() ?? 0);
  const ageDays = Math.max(0, (now - touched) / 86_400_000);
  const recency = 0.5 ** (ageDays / policy.halfLifeDays);
  const importance = m.importance ?? 0.5;
  // Verified usefulness and retrieval are separate terms: retrieval alone is capped at a small share,
  // so a memory that is fetched often but never helps cannot look valuable.
  const evidence = 2 * m.useful_count + m.success_count + 0.5 * m.reinforcement_count;
  const usefulness = Math.min(1, Math.log2(1 + evidence) / 4);
  const access = 0.1 * Math.min(1, Math.log2(1 + m.access_count) / 6);
  const harm = (m.harmful_count + 0.5 * m.failure_count) / Math.max(1, m.useful_count + m.success_count + m.harmful_count + m.failure_count);
  const topology = Math.min(1, Math.log2(1 + m.degree) / 3);
  const value = (0.35 + 0.65 * importance) * recency + 0.4 * usefulness + access + 0.25 * topology - 0.3 * harm;
  return Math.max(0, Math.min(2, value));
}

export async function policies(q: Queryable, tenantId: string): Promise<Record<string, RetentionPolicy>> {
  const { rows } = await q.query<{ kind: string; half_life_days: number; min_retention_days: number; archive_below: number }>(
    "SELECT kind, half_life_days, min_retention_days, archive_below FROM memory_retention_policies WHERE tenant_id = $1", [tenantId]);
  const out = { ...DEFAULT_RETENTION };
  for (const r of rows) out[r.kind] = { halfLifeDays: r.half_life_days, minRetentionDays: r.min_retention_days, archiveBelow: r.archive_below };
  return out;
}

/** Recompute strength for an agent's current memories and archive what decayed. */
export async function decayAgent(q: Queryable, tenantId: string, agentId: string, now = Date.now()) {
  const policy = await policies(q, tenantId);
  await q.query(
    `INSERT INTO memory_state (tenant_id, logical_id, agent_id)
     SELECT DISTINCT tenant_id, logical_id, agent_id FROM memory_versions
      WHERE tenant_id = $1 AND agent_id = $2 AND recorded_to IS NULL AND erased_at IS NULL
     ON CONFLICT DO NOTHING`, [tenantId, agentId]);
  const { rows } = await q.query<DecayInput & { logical_id: string; archived: boolean }>(
    `SELECT m.logical_id, m.kind::text, m.epistemic, m.origin_trust, m.derivation, m.importance, m.recorded_from, m.valid_to,
            s.last_accessed_at, s.last_reinforced_at, s.access_count, s.injected_count, s.success_count, s.failure_count,
            s.useful_count, s.harmful_count, s.reinforcement_count, (s.archived_at IS NOT NULL OR s.quarantined_at IS NOT NULL) AS archived,
            (SELECT count(*)::int FROM memory_dependencies d WHERE d.source_id = m.id OR d.derived_id = m.id)
              + CASE WHEN m.relation_subject IS NULL THEN 0 ELSE (SELECT count(*)::int FROM memory_versions r
                  WHERE r.tenant_id = m.tenant_id AND r.agent_id = m.agent_id AND r.recorded_to IS NULL AND r.id <> m.id
                    AND (r.relation_subject IN (m.relation_subject, m.relation_object) OR r.relation_object IN (m.relation_subject, m.relation_object))) END AS degree,
            (SELECT count(*)::int FROM procedures p WHERE p.memory_id = m.id AND p.status = 'approved') AS procedure_refs
       FROM memory_versions m JOIN memory_state s ON s.tenant_id = m.tenant_id AND s.logical_id = m.logical_id
      WHERE m.tenant_id = $1 AND m.agent_id = $2 AND m.recorded_to IS NULL AND m.erased_at IS NULL`,
    [tenantId, agentId],
  );
  let archived = 0, protectedCount = 0, updated = 0;
  for (const m of rows) {
    const p = policy[m.kind] ?? DEFAULT_RETENTION.semantic!;
    const guard = protection(m);
    const value = strength(m, now, p);
    const ageDays = (now - m.recorded_from.getTime()) / 86_400_000;
    const expiredWorking = m.kind === "working" && m.valid_to !== null && m.valid_to.getTime() <= now;
    const archive = !guard && !m.archived && (expiredWorking || (value < p.archiveBelow && ageDays >= p.minRetentionDays));
    if (guard) protectedCount++;
    await q.query(
      `UPDATE memory_state SET strength = $3, decayed_at = to_timestamp($4 / 1000.0), protected_reason = $5,
         archived_at = CASE WHEN $6 THEN to_timestamp($4 / 1000.0) ELSE archived_at END,
         archive_reason = CASE WHEN $6 THEN $7 ELSE archive_reason END, updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND logical_id = $2`,
      [tenantId, m.logical_id, value, now, guard, archive, expiredWorking ? "decay: working memory expired" : `decay: strength ${value.toFixed(3)} below ${p.archiveBelow}`],
    );
    updated++;
    if (archive) archived++;
  }
  return { evaluated: updated, archived, protected: protectedCount };
}
