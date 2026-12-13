import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, notFound } from "../errors.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { optionalText } from "../validate.ts";
import { assembleContext } from "../lib/neural-engine/context-assembly.ts";
import { COGNITIVE_COLUMNS, isErased, type CognitiveMemory } from "./store.ts";
import { enqueueIngestion } from "./events.ts";
import { scanSensitive } from "./guards.ts";
import { sha256 } from "./text.ts";

async function visibleVersion(q: Queryable, principal: Principal, agentId: string, memoryId: string) {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<CognitiveMemory & { erased_at: Date | null }>(
    `SELECT ${COGNITIVE_COLUMNS}, erased_at FROM memory_versions WHERE tenant_id = $1 AND id = $2 AND (agent_id = $3 OR scope = 'organization')`,
    [principal.tenantId, memoryId, agentId]);
  if (!rows[0]) throw notFound("Memory");
  return rows[0];
}

/** On-demand evidence expansion: the sources a derived memory was built from. */
export async function expandEvidence(db: Db, principal: Principal, agentId: string, memoryId: string) {
  const m = await visibleVersion(db, principal, agentId, memoryId);
  const { rows } = await db.query(
    `SELECT d.relation, ${COGNITIVE_COLUMNS.split(", ").map((c) => "s." + c).join(", ")}, s.erased_at
       FROM memory_dependencies d JOIN memory_versions s ON s.id = d.source_id
      WHERE d.derived_id = $1 AND s.tenant_id = $2 AND (s.agent_id=$3 OR s.scope='organization')
      ORDER BY s.recorded_from LIMIT 200`, [m.id, principal.tenantId, agentId]);
  return { memory: m, evidence: rows };
}

/**
 * Causal reconstruction: walk provenance upwards from a memory to the
 * ingestion item, agent event and execution that produced it.
 */
export async function provenance(db: Db, principal: Principal, agentId: string, memoryId: string) {
  const m = await visibleVersion(db, principal, agentId, memoryId);
  const { rows: chain } = await db.query(
    `WITH RECURSIVE up(id, depth, relation, via) AS (
       SELECT $1::uuid, 0, NULL::text, NULL::uuid
       UNION SELECT d.source_id, up.depth + 1, d.relation, up.id FROM up
         JOIN memory_dependencies d ON d.derived_id=up.id AND d.tenant_id=$2
         JOIN memory_versions parent ON parent.id=d.source_id AND parent.tenant_id=$2
         WHERE up.depth<6 AND (parent.agent_id=$3 OR parent.scope='organization'))
     SELECT up.depth, up.relation, up.via, v.id, v.logical_id, left(v.content, 300) AS content, v.kind, v.epistemic, v.origin_trust, v.derivation,
            v.source, v.recorded_from, v.verified_task_id, v.predecessor_id, v.erased_at
       FROM up JOIN memory_versions v ON v.id = up.id AND v.tenant_id = $2 ORDER BY up.depth, v.recorded_from LIMIT 300`,
    [m.id, principal.tenantId, agentId]);
  const ids = chain.map((c) => c.id);
  const ingestion = (await db.query(
    `SELECT id, source_kind, source_ref, origin_trust, status, created_at, processed_at FROM memory_ingestion
      WHERE tenant_id = $1 AND memory_ids && $2::uuid[] AND ($3::uuid IS NULL OR agent_id=$3)`, [principal.tenantId, ids, principal.agentId ?? null])).rows;
  const tasks = [...new Set(chain.map((c) => c.verified_task_id).filter(Boolean)
    .concat(ingestion.map((i) => /^task:([0-9a-f-]{36})$/.exec(i.source_ref)?.[1]).filter(Boolean)))];
  const executions = tasks.length ? (await db.query(
    `SELECT t.id, t.kind, t.status, t.operation_stage, t.input#>>'{operation,capability}' AS capability, t.created_at, t.finished_at,
            e.approach, e.verifier, e.observed_at
       FROM tasks t LEFT JOIN operation_evidence e ON e.task_id = t.id AND e.id = t.verified_evidence_id
      WHERE t.tenant_id = $1 AND t.id = ANY($2::uuid[]) AND ($3::uuid IS NULL OR t.agent_id=$3)`, [principal.tenantId, tasks, principal.agentId ?? null])).rows : [];
  const history = (await db.query(
    `SELECT id, recorded_from, recorded_to, valid_from, valid_to, predecessor_id, reason, erased_at FROM memory_versions
      WHERE tenant_id = $1 AND logical_id = $2 ORDER BY recorded_from`, [principal.tenantId, m.logical_id])).rows;
  return { memory: m, temporalHistory: history, derivation: chain, ingestion, executions };
}

/** Version-pinned context snapshot. Versions are immutable, so the text is reproducible. */
export async function recordSnapshot(q: Queryable, s: {
  tenantId: string; agentId: string; taskId: string | null; attempt: number | null; query: string; validAt: Date | null;
  params: Record<string, unknown>; memoryIds: string[]; text: string;
}) {
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO context_snapshots (tenant_id, agent_id, task_id, attempt, query, valid_at, known_at, params, memory_ids, text_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(), $7, $8, $9) RETURNING id`,
    [s.tenantId, s.agentId, s.taskId, s.attempt, s.query.slice(0, 4000), s.validAt, JSON.stringify(s.params), s.memoryIds, sha256(s.text)]);
  return rows[0]!.id;
}

/** Reproduce historical context from a snapshot and check it against the recorded hash. */
export async function reproduceSnapshot(db: Db, principal: Principal, agentId: string, snapshotId: string) {
  await getAgent(db, principal, agentId);
  const snap = (await db.query("SELECT * FROM context_snapshots WHERE tenant_id = $1 AND agent_id = $2 AND id = $3", [principal.tenantId, agentId, snapshotId])).rows[0];
  if (!snap) throw notFound("Context snapshot");
  if (snap.invalidated_at) return { snapshot: snap, reproducible: false, reason: "a pinned memory was erased" };
  const { rows } = await db.query<{ id: string; content: string; scope: string; source: string; valid_from: Date }>(
    "SELECT id, content, scope, source, valid_from FROM memory_versions WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [principal.tenantId, snap.memory_ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ordered = (snap.memory_ids as string[]).map((id) => byId.get(id)).filter(Boolean) as typeof rows;
  const context = assembleContext({ memories: ordered.map((r) => ({ id: r.id, content: r.content, scope: r.scope, source: r.source, validFrom: r.valid_from })) },
    { tokenBudget: Number(snap.params.tokenBudget) || undefined });
  return { snapshot: snap, reproducible: sha256(context.text) === snap.text_sha256, text: context.text };
}

/**
 * Portable agent memory: a self-describing JSON document with provenance.
 * Erased, archived and quarantined memories are excluded.
 */
export async function exportMemory(db: Db, principal: Principal, agentId: string, options: { projectKey?: string | null } = {}) {
  requirePermission(principal, "read");
  const agent = await getAgent(db, principal, agentId);
  const { rows } = await db.query(
    `SELECT m.id, m.logical_id, m.content, m.kind, m.scope, m.epistemic, m.origin_trust, m.derivation, m.project_key, m.confidence, m.importance,
            m.valid_from, m.valid_to, m.recorded_from, m.source, m.fact_key, m.verified_task_id,
            CASE WHEN m.relation_subject IS NULL THEN NULL ELSE json_build_array(m.relation_subject, m.relation_predicate, m.relation_object) END AS relation,
            coalesce((SELECT json_agg(json_build_object('source', d.source_id, 'relation', d.relation)) FROM memory_dependencies d WHERE d.derived_id = m.id), '[]') AS derived_from
       FROM memory_versions m LEFT JOIN memory_state s ON s.tenant_id = m.tenant_id AND s.logical_id = m.logical_id
      WHERE m.tenant_id = $1 AND (m.agent_id = $2 OR m.scope = 'organization') AND m.recorded_to IS NULL AND m.erased_at IS NULL
        AND s.archived_at IS NULL AND s.quarantined_at IS NULL AND ($3::text IS NULL OR m.project_key = $3)
      ORDER BY m.recorded_from LIMIT 10000`, [principal.tenantId, agentId, options.projectKey ?? null]);
  return { format: "avraxe-memory-v1", exportedAt: new Date().toISOString(), agent: { id: agent.id, name: agent.name }, memories: rows };
}

/**
 * Import portable memory (from another Avraxe agent or runtime). Imported
 * content is evidence about what another system recorded, not authority: it
 * enters through governed ingestion as external claims and is subject to
 * tombstones, sensitive-data and poisoning gates.
 */
export async function importMemory(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>) {
  requirePermission(principal, "write");
  if (body.format !== "avraxe-memory-v1" || !Array.isArray(body.memories)) throw badRequest("Expected an avraxe-memory-v1 document");
  if (body.memories.length > 2000) throw badRequest("Import at most 2000 memories per request");
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    let queued = 0, skipped = 0;
    for (const item of body.memories as Record<string, unknown>[]) {
      const content = typeof item?.content === "string" ? item.content.slice(0, 4000) : "";
      if (!content || (await isErased(tx, principal.tenantId, content))) { skipped++; continue; }
      const r = await enqueueIngestion(tx, principal.tenantId, {
        agentId, sourceKind: "agent_observation", sourceRef: `import:${String(item.id ?? sha256(content)).slice(0, 80)}`, originTrust: "external",
        payload: { content, kind: item.kind === "semantic" ? "semantic" : "episodic", importance: typeof item.importance === "number" ? item.importance : 0.3 },
        dedupeKey: `import:${agentId}:${principal.principalId}:${sha256(content)}`, submittedBy: principal.principalId,
      });
      if (r.created) queued++; else skipped++;
    }
    return { queued, skipped, originTrust: "external" };
  });
}

/**
 * AGENTS.md interoperability: a projection of owner instructions, approved
 * procedures and known failure patterns as an AGENTS.md document. PostgreSQL
 * remains canonical; this is generated, never edited in place.
 */
export async function agentsMarkdown(db: Db, principal: Principal, agentId: string, projectKey: string | null) {
  const agent = await getAgent(db, principal, agentId);
  const pick = async (where: string) => (await db.query<{ content: string; id: string }>(
    `SELECT m.id, m.content FROM memory_versions m LEFT JOIN memory_state s ON s.tenant_id = m.tenant_id AND s.logical_id = m.logical_id
      WHERE m.tenant_id = $1 AND (m.agent_id = $2 OR m.scope = 'organization') AND m.recorded_to IS NULL AND m.erased_at IS NULL
        AND s.archived_at IS NULL AND s.quarantined_at IS NULL AND ($3::text IS NULL OR m.project_key IS NULL OR m.project_key = $3) AND ${where}
      ORDER BY m.importance DESC NULLS LAST, m.recorded_from DESC LIMIT 50`, [principal.tenantId, agentId, projectKey])).rows;
  const instructions = await pick("m.epistemic = 'instruction'");
  const procedures = await pick("m.kind = 'procedural' AND m.epistemic = 'verified_fact'");
  const failures = await pick("m.kind = 'failure' AND m.derivation = 'pattern'");
  const preferences = await pick("m.kind = 'preference' AND m.origin_trust IN ('owner', 'operator')");
  const section = (title: string, items: { content: string; id: string }[]) =>
    items.length ? `## ${title}\n\n${items.map((i) => `- ${scanSensitive(i.content).redacted.replace(/\n+/g, " ")} <!-- avraxe:${i.id} -->`).join("\n")}\n` : "";
  return [
    `# AGENTS.md — ${agent.name}${projectKey ? ` (${projectKey})` : ""}`,
    "",
    "Generated from Avraxe memory. PostgreSQL is canonical; regenerate rather than edit. Comments carry memory version ids for provenance.",
    "",
    section("Instructions (owner)", instructions), section("Verified procedures", procedures),
    section("Known recurring failures", failures), section("Preferences", preferences),
  ].filter((part) => part !== "").join("\n");
}

export async function contradictionsList(db: Db, principal: Principal, agentId: string, status: string | null) {
  await getAgent(db, principal, agentId);
  const { rows } = await db.query(
    `SELECT c.id, c.status, c.detail, c.detected_at, c.resolved_at, a.id AS memory_a, left(a.content, 300) AS content_a, b.id AS memory_b, left(b.content, 300) AS content_b
       FROM memory_contradictions c JOIN memory_versions a ON a.id = c.memory_a JOIN memory_versions b ON b.id = c.memory_b
      WHERE c.tenant_id = $1 AND c.agent_id = $2 AND ($3::text IS NULL OR c.status = $3) ORDER BY c.detected_at DESC LIMIT 200`,
    [principal.tenantId, agentId, status]);
  return rows;
}

export async function resolveContradiction(db: Db, principal: Principal, agentId: string, id: string, body: Record<string, unknown>) {
  requirePermission(principal, "write");
  await getAgent(db, principal, agentId);
  const status = body.status === "dismissed" ? "dismissed" : "resolved";
  const note = optionalText(body.note, "note", 1000);
  const { rows } = await db.query(
    `UPDATE memory_contradictions SET status = $4, resolved_at = clock_timestamp(), detail = detail || jsonb_build_object('note', $5::text)
      WHERE tenant_id = $1 AND agent_id = $2 AND id = $3 AND status = 'open' RETURNING *`, [principal.tenantId, agentId, id, status, note]);
  if (!rows[0]) throw notFound("Open contradiction");
  return rows[0];
}

/** Memory explorer: current memories with their cognitive state. */
export async function explore(db: Db, principal: Principal, agentId: string, filters: URLSearchParams) {
  await getAgent(db, principal, agentId);
  const kind = filters.get("kind"), epistemic = filters.get("epistemic"), state = filters.get("state") ?? "active", project = filters.get("project");
  const { rows } = await db.query(
    `SELECT m.id, m.logical_id, m.content, m.kind, m.scope, m.epistemic, m.origin_trust, m.derivation, m.project_key, m.importance, m.confidence,
            m.valid_from, m.valid_to, m.recorded_from, m.source, m.verified_task_id,
            s.strength, s.access_count, s.injected_count, s.success_count, s.useful_count, s.harmful_count, s.reinforcement_count,
            s.protected_reason, s.dispute_status, s.belief_confidence, s.archived_at, s.archive_reason, s.quarantined_at, s.quarantine_reason
       FROM memory_versions m LEFT JOIN memory_state s ON s.tenant_id = m.tenant_id AND s.logical_id = m.logical_id
      WHERE m.tenant_id = $1 AND (m.agent_id = $2 OR m.scope = 'organization') AND m.recorded_to IS NULL AND m.erased_at IS NULL
        AND ($3::text IS NULL OR m.kind::text = $3) AND ($4::text IS NULL OR m.epistemic = $4) AND ($6::text IS NULL OR m.project_key = $6)
        AND CASE $5 WHEN 'archived' THEN s.archived_at IS NOT NULL WHEN 'quarantined' THEN s.quarantined_at IS NOT NULL WHEN 'all' THEN true
                    ELSE s.archived_at IS NULL AND s.quarantined_at IS NULL END
      ORDER BY m.recorded_from DESC LIMIT 500`, [principal.tenantId, agentId, kind, epistemic, state, project]);
  return rows;
}
