import type { Queryable } from "../db/pool.ts";
import { AppError } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { contradictingPairs } from "../memory/contradictions.ts";
import { scanInjection } from "./guards.ts";
import { insertMemory, reinforce, type CognitiveMemory, COGNITIVE_COLUMNS } from "./store.ts";
import { clip, contentHash, sentences, similarity, terms } from "./text.ts";

/**
 * Dreaming: scheduled background consolidation over an agent's memory. Every
 * step is deterministic and evidence-linked; derived memories carry
 * dependency edges to their sources so they can be expanded, audited and
 * invalidated. Sources are never rewritten: redundant ones are archived
 * (reversibly) with a duplicate_of link.
 */

const WINDOW = 2000;
/** Erased content is never recreated; any other failure aborts the run. */
const tombstoned = (e: unknown) => { if (!(e instanceof AppError && e.code === "MEMORY_ERASED")) throw e; };
type Row = CognitiveMemory & { archived: boolean };

async function activeRows(q: Queryable, tenantId: string, agentId: string): Promise<Row[]> {
  const { rows } = await q.query<Row>(
    `SELECT ${COGNITIVE_COLUMNS.split(", ").map((c) => "m." + c).join(", ")}, (s.archived_at IS NOT NULL OR s.quarantined_at IS NOT NULL) AS archived
       FROM memory_versions m LEFT JOIN memory_state s ON s.tenant_id = m.tenant_id AND s.logical_id = m.logical_id
      WHERE m.tenant_id = $1 AND m.agent_id = $2 AND m.recorded_to IS NULL AND m.erased_at IS NULL
      ORDER BY m.recorded_from DESC LIMIT ${WINDOW}`,
    [tenantId, agentId],
  );
  return rows;
}

const rank = (m: Row) => (m.epistemic === "verified_fact" ? 4 : m.epistemic === "instruction" ? 3 : m.origin_trust === "owner" ? 2 : 1);

async function link(q: Queryable, tenantId: string, derived: string, source: string, relation: string) {
  await q.query("INSERT INTO memory_dependencies (tenant_id, derived_id, source_id, relation) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
    [tenantId, derived, source, relation]);
}

async function archive(q: Queryable, tenantId: string, logicalId: string, reason: string) {
  await q.query(
    `UPDATE memory_state SET archived_at = clock_timestamp(), archive_reason = $3, updated_at = clock_timestamp()
      WHERE tenant_id = $1 AND logical_id = $2 AND archived_at IS NULL AND protected_reason IS NULL`, [tenantId, logicalId, reason]);
}

/** 1. Redundancy: exact and near duplicates collapse onto one canonical memory. */
async function consolidate(q: Queryable, tenantId: string, agentId: string, rows: Row[]) {
  const live = rows.filter((r) => !r.archived && r.derivation !== "pattern" && r.kind !== "working");
  const termCache = new Map(live.map((r) => [r.id, terms(r.content)]));
  const merged = new Set<string>();
  let count = 0;
  const ordered = [...live].sort((a, b) => rank(b) - rank(a) || a.recorded_from.getTime() - b.recorded_from.getTime());
  for (let i = 0; i < ordered.length; i++) {
    const canonical = ordered[i]!;
    if (merged.has(canonical.id) || canonical.fact_key) continue;
    for (let j = i + 1; j < ordered.length && j < i + 400; j++) {
      const other = ordered[j]!;
      if (merged.has(other.id) || other.kind !== canonical.kind || other.fact_key || other.epistemic === "instruction") continue;
      const same = contentHash(other.content) === contentHash(canonical.content) || similarity(termCache.get(canonical.id)!, termCache.get(other.id)!) >= 0.85;
      if (!same) continue;
      await link(q, tenantId, other.id, canonical.id, "duplicate_of");
      await archive(q, tenantId, other.logical_id, `consolidated into ${canonical.logical_id}`);
      await reinforce(q, tenantId, agentId, canonical.logical_id, 0.1);
      merged.add(other.id);
      count++;
    }
  }
  return count;
}

/** 2. Recurring failures become a protected pattern memory surfaced before similar work. */
async function failurePatterns(q: Queryable, tenantId: string, agentId: string, rows: Row[]) {
  const failures = rows.filter((r) => r.kind === "failure" && r.derivation === "original");
  const patterns = rows.filter((r) => r.kind === "failure" && r.derivation === "pattern");
  const covered = new Map<string, string>();
  if (patterns.length) {
    const { rows: deps } = await q.query<{ derived_id: string; source_id: string }>(
      "SELECT derived_id, source_id FROM memory_dependencies WHERE derived_id = ANY($1::uuid[]) AND relation = 'pattern_of'", [patterns.map((p) => p.id)]);
    for (const d of deps) covered.set(d.source_id, d.derived_id);
  }
  const key = (r: Row) => /capability ([a-z0-9._-]+)/i.exec(r.content)?.[1] ?? null;
  const clusters: Row[][] = [];
  for (const f of failures) {
    const home = clusters.find((c) => (key(c[0]!) && key(c[0]!) === key(f)) || similarity(c[0]!.content, f.content) >= 0.5);
    if (home) home.push(f); else clusters.push([f]);
  }
  let created = 0, extended = 0;
  for (const cluster of clusters.filter((c) => c.length >= 2)) {
    const existing = cluster.map((f) => covered.get(f.id)).find(Boolean);
    const fresh = cluster.filter((f) => !covered.has(f.id));
    if (existing) {
      for (const f of fresh) await link(q, tenantId, existing, f.id, "pattern_of");
      if (fresh.length) { await reinforce(q, tenantId, agentId, patterns.find((p) => p.id === existing)!.logical_id, 0.2); extended++; }
      continue;
    }
    const first = cluster.reduce((a, b) => (a.recorded_from < b.recorded_from ? a : b));
    const last = cluster.reduce((a, b) => (a.recorded_from > b.recorded_from ? a : b));
    const content = clip(`Recurring failure (${cluster.length} occurrences, ${first.recorded_from.toISOString().slice(0, 10)} to ${last.recorded_from.toISOString().slice(0, 10)}): ${clip(last.content, 600)} Check this failure mode before repeating the approach.`, 1200);
    try {
      await insertMemory(q, { tenantId, agentId, content, source: "dream:failure-pattern", kind: "failure", epistemic: "belief", originTrust: "agent",
        derivation: "pattern", importance: 0.8, sources: cluster.map((f) => ({ id: f.id, relation: "pattern_of" as const })), reason: "Recurring failure detected by consolidation" });
      created++;
    } catch (e) { tombstoned(e); }
  }
  return { created, extended };
}

/** 3. Contradictions are recorded as open questions; both memories stay. */
async function contradictions(q: Queryable, tenantId: string, agentId: string, rows: Row[]) {
  let found = 0;
  for (const pair of contradictingPairs(rows.filter((r) => !r.archived))) {
    const [a, b] = pair.a.id < pair.b.id ? [pair.a, pair.b] : [pair.b, pair.a];
    const { rows: inserted } = await q.query<{ id: string }>(
      `INSERT INTO memory_contradictions (tenant_id, agent_id, memory_a, memory_b, detail) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (memory_a, memory_b) DO NOTHING RETURNING id`,
      [tenantId, agentId, a.id, b.id, JSON.stringify({ subject: pair.subject, attribute: pair.attribute, quoteA: pair.quoteA, quoteB: pair.quoteB })],
    );
    if (!inserted[0]) continue;
    found++;
    await emit(q, tenantId, "memory.contradiction_detected", a.id, { agentId, logicalId: a.logical_id, otherMemoryId: b.id, contradictionId: inserted[0].id, status: "open" });
  }
  return found;
}

/** 4. Hierarchical summaries: one per (day, project) group of older episodic memories. */
async function summaries(q: Queryable, tenantId: string, agentId: string, rows: Row[], now: number) {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    if (r.kind !== "episodic" || r.derivation !== "original" || now - r.recorded_from.getTime() < 86_400_000) continue;
    const key = `${r.recorded_from.toISOString().slice(0, 10)}|${r.project_key ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  let created = 0;
  for (const [key, members] of groups) {
    if (members.length < 3) continue;
    const source = `dream:summary:${key}`;
    const exists = await q.query("SELECT 1 FROM memory_versions WHERE tenant_id = $1 AND agent_id = $2 AND source = $3 AND erased_at IS NULL LIMIT 1", [tenantId, agentId, source]);
    if (exists.rows.length) continue;
    // Extractive summary: the sentences sharing the most vocabulary with the group.
    const frequency = new Map<string, number>();
    for (const m of members) for (const t of terms(m.content)) frequency.set(t, (frequency.get(t) ?? 0) + 1);
    const scored = members.flatMap((m) => sentences(m.content).map((s) => ({ s, score: [...terms(s)].reduce((a, t) => a + (frequency.get(t) ?? 0), 0) / Math.sqrt(1 + terms(s).size) })));
    const chosen: string[] = [];
    for (const { s } of scored.sort((a, b) => b.score - a.score)) {
      if (chosen.some((c) => similarity(c, s) > 0.6)) continue;
      chosen.push(clip(s, 300));
      if (chosen.join(" ").length > 900) break;
    }
    const [day, project] = key.split("|");
    const verified = members.some((m) => m.epistemic === "verified_fact");
    try {
      await insertMemory(q, { tenantId, agentId, source, kind: "episodic", epistemic: "experience", originTrust: "agent", derivation: "summary",
        projectKey: project || null, importance: verified ? 0.6 : 0.45, reason: "Hierarchical summary by consolidation",
        content: clip(`Summary of ${members.length} experiences on ${day}${project ? ` in ${project}` : ""}: ${chosen.join(" ")}`, 1500),
        sources: members.map((m) => ({ id: m.id, relation: "summarizes" as const })) });
      created++;
    } catch (e) { tombstoned(e); }
  }
  return created;
}

/** 5. Verified lessons: repeated independently verified success for one capability. */
async function lessons(q: Queryable, tenantId: string, agentId: string, rows: Row[]) {
  const byCapability = new Map<string, Row[]>();
  for (const r of rows) {
    const cap = r.epistemic === "verified_fact" && r.derivation === "original" ? /^Verified outcome \(([^)]+)\)/.exec(r.content)?.[1] : undefined;
    if (cap) byCapability.set(cap, [...(byCapability.get(cap) ?? []), r]);
  }
  let created = 0, reinforced = 0;
  for (const [cap, outcomes] of byCapability) {
    if (outcomes.length < 2) continue;
    const source = `dream:lesson:${cap}`;
    const existing = rows.find((r) => r.source === source);
    if (existing) {
      for (const o of outcomes) await link(q, tenantId, existing.id, o.id, "supports");
      await reinforce(q, tenantId, agentId, existing.logical_id, 0.1);
      reinforced++;
      continue;
    }
    const approaches = [...new Set(outcomes.map((o) => /Approach ([^,]+), independently checked by ([^.]+)/.exec(o.content)?.slice(1, 3).join(" verified by ")).filter(Boolean))];
    const latest = outcomes.reduce((a, b) => (a.recorded_from > b.recorded_from ? a : b));
    try {
      await insertMemory(q, { tenantId, agentId, source, kind: "procedural", epistemic: "verified_fact", originTrust: "agent", derivation: "lesson",
        verifiedTaskId: latest.verified_task_id, importance: 0.8, reason: "Lesson promoted from repeated verified outcomes",
        content: clip(`Lesson: ${cap} succeeded ${outcomes.length} times under independent verification. Working approaches: ${approaches.join("; ") || "see evidence"}.`, 1200),
        sources: outcomes.map((o) => ({ id: o.id, relation: "lesson_from" as const })) });
      created++;
    } catch (e) { tombstoned(e); }
  }
  return { created, reinforced };
}

/** 6. Belief reevaluation from supports, reinforcement and contradictions. */
async function beliefs(q: Queryable, tenantId: string, agentId: string) {
  const { rowCount } = await q.query(
    `WITH b AS (
       SELECT m.logical_id,
         (SELECT count(*) FROM memory_dependencies d WHERE d.derived_id = m.id AND d.relation IN ('supports', 'lesson_from', 'pattern_of')) AS supports,
         (SELECT count(*) FROM memory_contradictions c WHERE c.status = 'open' AND (c.memory_a = m.id OR c.memory_b = m.id)) AS against,
         EXISTS (SELECT 1 FROM memory_contradictions c JOIN memory_versions o ON o.id = CASE WHEN c.memory_a = m.id THEN c.memory_b ELSE c.memory_a END
                  WHERE (c.memory_a = m.id OR c.memory_b = m.id) AND c.status = 'open' AND o.epistemic = 'verified_fact' AND m.epistemic <> 'verified_fact') AS refuted
       FROM memory_versions m
      WHERE m.tenant_id = $1 AND m.agent_id = $2 AND m.recorded_to IS NULL AND m.erased_at IS NULL)
     UPDATE memory_state s SET
       belief_confidence = (1.0 + b.supports + s.reinforcement_count) / (2.0 + b.supports + s.reinforcement_count + 2 * b.against),
       dispute_status = CASE WHEN b.refuted THEN 'refuted' WHEN b.against > 0 THEN 'disputed' WHEN b.supports + s.reinforcement_count >= 2 THEN 'supported' ELSE 'none' END,
       updated_at = clock_timestamp()
      FROM b WHERE s.tenant_id = $1 AND s.logical_id = b.logical_id`,
    [tenantId, agentId],
  );
  return rowCount ?? 0;
}

/** 7. Usefulness: memories injected into executions are credited with the outcome. */
async function creditOutcomes(q: Queryable, tenantId: string, agentId: string, since: Date | null, until: Date) {
  const { rowCount } = await q.query(
    `WITH outcome AS (
       SELECT m.logical_id, count(*) AS injected, count(*) FILTER (WHERE t.status = 'succeeded') AS ok, count(*) FILTER (WHERE t.status = 'failed') AS bad
         FROM task_context c JOIN tasks t ON t.id = c.task_id JOIN memory_versions m ON m.id = c.memory_id
        WHERE t.tenant_id = $1 AND t.agent_id = $2 AND c.injected AND t.finished_at IS NOT NULL
          AND t.finished_at > coalesce($3, '-infinity'::timestamptz) AND t.finished_at <= $4
        GROUP BY m.logical_id)
     UPDATE memory_state s SET injected_count = injected_count + outcome.injected, success_count = success_count + outcome.ok,
            failure_count = failure_count + outcome.bad, updated_at = clock_timestamp()
       FROM outcome WHERE s.tenant_id = $1 AND s.logical_id = outcome.logical_id`,
    [tenantId, agentId, since, until],
  );
  return rowCount ?? 0;
}

/** 8. Procedures: record outcomes of applicable runs finished since the watermark. */
async function procedureOutcomes(q: Queryable, tenantId: string, agentId: string, since: Date | null) {
  const { rowCount } = await q.query(
    `INSERT INTO procedure_outcomes (procedure_id, task_id, success, attempts, duration_ms)
     SELECT p.id, t.id, t.operation_stage = 'VERIFIED_COMPLETE', t.attempts, (extract(epoch FROM t.finished_at - t.created_at) * 1000)::int
       FROM procedures p JOIN tasks t ON t.tenant_id = p.tenant_id AND t.kind = 'operation'
        AND t.input#>>'{operation,capability}' = p.applicability->>'capability'
        AND (p.scope = 'organization' OR t.agent_id = p.agent_id)
      WHERE p.tenant_id = $1 AND p.status = 'approved' AND (p.scope = 'organization' OR p.agent_id = $2)
        AND t.finished_at IS NOT NULL AND t.finished_at > p.decided_at AND t.finished_at > coalesce($3, '-infinity'::timestamptz)
        AND NOT (t.id = ANY(p.evidence_task_ids))
     ON CONFLICT DO NOTHING`,
    [tenantId, agentId, since],
  );
  return rowCount ?? 0;
}

/** 9. Poisoning repair: untrusted memories carrying injection text, and anything derived from them, are quarantined. */
async function poisoning(q: Queryable, tenantId: string, rows: Row[]) {
  const suspicious = rows.filter((r) => !r.archived && r.origin_trust !== "owner" && scanInjection(r.content).length);
  if (!suspicious.length) return 0;
  const { rows: closure } = await q.query<{ logical_id: string }>(
    `WITH RECURSIVE c(id) AS (SELECT unnest($2::uuid[]) UNION
       SELECT d.derived_id FROM c JOIN memory_dependencies d ON d.source_id = c.id AND d.relation IN ('derived_from', 'summarizes', 'pattern_of', 'lesson_from'))
     SELECT DISTINCT m.logical_id FROM c JOIN memory_versions m ON m.id = c.id WHERE m.tenant_id = $1`,
    [tenantId, suspicious.map((s) => s.id)],
  );
  const { rowCount } = await q.query(
    `UPDATE memory_state SET quarantined_at = clock_timestamp(), quarantine_reason = 'poisoning scan: instruction-shaped untrusted content or derived from it', updated_at = clock_timestamp()
      WHERE tenant_id = $1 AND logical_id = ANY($2::uuid[]) AND quarantined_at IS NULL`,
    [tenantId, closure.map((c) => c.logical_id)],
  );
  return rowCount ?? 0;
}

export async function dreamAgent(q: Queryable, tenantId: string, agentId: string, watermark: Date | null, until: Date, now = Date.now()) {
  const rows = await activeRows(q, tenantId, agentId);
  const stats: Record<string, unknown> = { reviewed: rows.length };
  stats.quarantined = await poisoning(q, tenantId, rows);
  const clean = stats.quarantined ? await activeRows(q, tenantId, agentId) : rows;
  stats.consolidated = await consolidate(q, tenantId, agentId, clean);
  stats.failurePatterns = await failurePatterns(q, tenantId, agentId, clean);
  stats.contradictions = await contradictions(q, tenantId, agentId, clean);
  stats.summaries = await summaries(q, tenantId, agentId, clean, now);
  stats.lessons = await lessons(q, tenantId, agentId, clean);
  stats.creditedMemories = await creditOutcomes(q, tenantId, agentId, watermark, until);
  stats.procedureOutcomes = await procedureOutcomes(q, tenantId, agentId, watermark);
  stats.beliefsReevaluated = await beliefs(q, tenantId, agentId);
  return stats;
}
