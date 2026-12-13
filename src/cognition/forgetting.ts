import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, forbidden, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { text } from "../validate.ts";
import { CONTENT_RELATIONS, ensureState } from "./store.ts";
import { contentHash, sha256 } from "./text.ts";

/**
 * Forgetting has three strengths:
 *  - archive: reversible. Hidden from recall and context; versions untouched.
 *  - quarantine: reversible, set by poisoning detection; owner restores.
 *  - erase: irreversible, owner only. Blanks every version of the logical
 *    memory and, transitively, every memory derived from its text; removes
 *    embeddings, graph relations and provenance links; invalidates context
 *    snapshots, scrubs cached event payloads, retires dependent procedures and
 *    rebuilds the awareness projection. A hash tombstone prevents the content
 *    from being recreated by ingestion, consolidation or import.
 *
 * Erasure cannot reach database backups, off-site encrypted copies, provider
 * logs, or text already sent to a model provider; see docs/COGNITIVE_MEMORY.md.
 */

async function memoryScope(q: Queryable, principal: Principal, agentId: string, memoryId: string) {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<{ logical_id: string; agent_id: string; scope: string; recorded_by: string | null; importance: number | null }>(
    `SELECT logical_id, agent_id, scope, recorded_by, importance FROM memory_versions
      WHERE tenant_id = $1 AND id = $2 AND (agent_id = $3 OR scope = 'organization') AND erased_at IS NULL`,
    [principal.tenantId, memoryId, agentId],
  );
  const m = rows[0];
  if (!m) throw notFound("Memory");
  if (m.scope === "organization") requirePermission(principal, "admin");
  return m;
}

/** Agent-managed memory: an agent may archive and restore its own memories. */
export async function archiveMemory(db: Db, principal: Principal, agentId: string, memoryId: string, body: Record<string, unknown>) {
  requirePermission(principal, "write");
  const reason = text(body.reason, "reason", 500);
  return withTransaction(db, async (tx) => {
    const m = await memoryScope(tx, principal, agentId, memoryId);
    await ensureState(tx, principal.tenantId, m.agent_id, m.logical_id, m.importance);
    const { rows } = await tx.query(
      `UPDATE memory_state SET archived_at = coalesce(archived_at, clock_timestamp()), archive_reason = coalesce(archive_reason, $3), updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND logical_id = $2 RETURNING logical_id, archived_at, archive_reason`,
      [principal.tenantId, m.logical_id, `explicit: ${reason}`],
    );
    await emit(tx, principal.tenantId, "memory.archived", memoryId, { agentId: m.agent_id, logicalId: m.logical_id, reason, by: principal.principalId });
    return rows[0];
  });
}

export async function restoreMemory(db: Db, principal: Principal, agentId: string, memoryId: string) {
  requirePermission(principal, "write");
  return withTransaction(db, async (tx) => {
    const m = await memoryScope(tx, principal, agentId, memoryId);
    const state = (await tx.query<{ quarantined_at: Date | null }>(
      "SELECT quarantined_at FROM memory_state WHERE tenant_id = $1 AND logical_id = $2 FOR UPDATE", [principal.tenantId, m.logical_id])).rows[0];
    // Only the owner can release quarantined (possibly poisoned) content.
    if (state?.quarantined_at) requirePermission(principal, "admin");
    const { rows } = await tx.query(
      `UPDATE memory_state SET archived_at = NULL, archive_reason = NULL, quarantined_at = NULL, quarantine_reason = NULL,
         strength = greatest(strength, 0.5), updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND logical_id = $2 RETURNING logical_id, strength`,
      [principal.tenantId, m.logical_id],
    );
    await emit(tx, principal.tenantId, "memory.restored", memoryId, { agentId: m.agent_id, logicalId: m.logical_id, by: principal.principalId });
    return rows[0] ?? { logical_id: m.logical_id };
  });
}

/** Transitive closure of logical memories whose text derives from `roots`. */
async function dependents(q: Queryable, tenantId: string, roots: string[]): Promise<string[]> {
  const { rows } = await q.query<{ logical_id: string }>(
    `WITH RECURSIVE closure(logical_id) AS (
       SELECT unnest($2::uuid[])
       UNION
       SELECT derived.logical_id FROM closure
         JOIN memory_versions src ON src.tenant_id = $1 AND src.logical_id = closure.logical_id
         JOIN memory_dependencies d ON d.source_id = src.id AND d.relation = ANY($3::text[])
         JOIN memory_versions derived ON derived.id = d.derived_id
     ) SELECT logical_id FROM closure`,
    [tenantId, roots, CONTENT_RELATIONS],
  );
  return rows.map((r) => r.logical_id);
}

export async function eraseMemory(db: Db, principal: Principal, agentId: string, memoryId: string, body: Record<string, unknown>) {
  requirePermission(principal, "admin");
  if (principal.agentId) throw forbidden();
  const reason = text(body.reason, "reason", 1000);
  return withTransaction(db, async (tx) => {
    const m = await memoryScope(tx, principal, agentId, memoryId);
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`erase:${principal.tenantId}`]);
    const logicalIds = await dependents(tx, principal.tenantId, [m.logical_id]);
    const versions = await tx.query<{ id: string; logical_id: string; agent_id: string; content: string; fact_key: string | null }>(
      `SELECT id, logical_id, agent_id, content, fact_key FROM memory_versions
        WHERE tenant_id = $1 AND logical_id = ANY($2::uuid[]) AND erased_at IS NULL FOR UPDATE`,
      [principal.tenantId, logicalIds],
    );
    const ids = versions.rows.map((v) => v.id);
    const rootVersions = versions.rows.filter((v) => v.logical_id === m.logical_id);
    const hashes = [...new Set(versions.rows.map((v) => contentHash(v.content)))];
    const factKey = rootVersions.find((v) => v.fact_key)?.fact_key ?? null;

    // Event-time evidence spans quote the erased text.
    const eventTimes = await tx.query("DELETE FROM memory_event_times WHERE tenant_id = $1 AND version_id = ANY($2::uuid[])", [principal.tenantId, ids]);
    // Inactive-model vectors (migration 021) are derived from the erased text too.
    const stagedEmbeddings = await tx.query("DELETE FROM memory_embeddings WHERE tenant_id = $1 AND version_id = ANY($2::uuid[])", [principal.tenantId, ids]);
    const links = await tx.query("DELETE FROM memory_dependencies WHERE source_id = ANY($1::uuid[]) OR derived_id = ANY($1::uuid[])", [ids]);
    const contradictions = await tx.query(
      `UPDATE memory_contradictions SET status = 'dismissed', resolved_at = clock_timestamp(), detail = detail || '{"erased": true}'::jsonb
        WHERE (memory_a = ANY($1::uuid[]) OR memory_b = ANY($1::uuid[])) AND status = 'open'`, [ids]);
    const snapshots = await tx.query(
      "UPDATE context_snapshots SET invalidated_at = clock_timestamp() WHERE tenant_id = $1 AND memory_ids && $2::uuid[] AND invalidated_at IS NULL",
      [principal.tenantId, ids]);
    const procedures = await tx.query(
      `UPDATE procedures SET status = 'retired', decided_at = clock_timestamp() WHERE tenant_id = $1 AND memory_id = ANY($2::uuid[]) AND status <> 'retired'`,
      [principal.tenantId, ids]);
    const events = await tx.query(
      `UPDATE agent_events SET payload = (payload - 'content' - 'relation') || '{"erased": true}'::jsonb
        WHERE tenant_id = $1 AND (payload->>'memoryId' = ANY($2::text[]) OR payload->>'logicalId' = ANY($3::text[]))`,
      [principal.tenantId, ids, logicalIds]);
    const ingestion = await tx.query(
      `UPDATE memory_ingestion SET payload = '{"erased": true}'::jsonb, decision = '{"erased": true}'::jsonb
        WHERE tenant_id = $1 AND memory_ids && $2::uuid[]`, [principal.tenantId, ids]);
    await tx.query(
      `UPDATE memory_versions SET content = '[erased]', source = 'erased', reason = 'Erased', embedding = NULL, embedding_model = NULL,
         fact_key = NULL, relation_subject = NULL, relation_predicate = NULL, relation_object = NULL,
         recorded_to = coalesce(recorded_to, greatest(date_trunc('milliseconds', clock_timestamp()), recorded_from + interval '1 millisecond')),
         erased_at = clock_timestamp()
        WHERE id = ANY($1::uuid[])`, [ids]);
    await tx.query(
      `UPDATE memory_state SET archived_at = coalesce(archived_at, clock_timestamp()), archive_reason = coalesce(archive_reason, 'erased'), strength = 0, updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND logical_id = ANY($2::uuid[])`, [principal.tenantId, logicalIds]);
    const invalidated = {
      versions: ids.length, dependentMemories: logicalIds.length - 1, embeddings: ids.length, provenanceLinks: links.rowCount,
      contradictions: contradictions.rowCount, contextSnapshots: snapshots.rowCount, procedures: procedures.rowCount,
      eventPayloads: events.rowCount, ingestionRecords: ingestion.rowCount, eventTimes: eventTimes.rowCount, stagedEmbeddings: stagedEmbeddings.rowCount,
    };
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO memory_erasures (tenant_id, agent_id, logical_id, content_hashes, fact_key_hash, reason, requested_by, cascaded_logical_ids, invalidated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [principal.tenantId, m.agent_id, m.logical_id, hashes, factKey ? sha256(factKey) : null, reason, principal.principalId,
        logicalIds.filter((id) => id !== m.logical_id), JSON.stringify(invalidated)],
    );
    // Projections that summarise memory are rebuilt from the scrubbed event log.
    const agents = [...new Set(versions.rows.map((v) => v.agent_id))];
    await tx.query("DELETE FROM agent_awareness WHERE tenant_id = $1 AND agent_id = ANY($2::uuid[])", [principal.tenantId, agents]);
    await emit(tx, principal.tenantId, "memory.erased", memoryId, { agentId: m.agent_id, logicalId: m.logical_id, by: principal.principalId, cascaded: logicalIds.length - 1 });
    return { erasureId: rows[0]!.id, logicalId: m.logical_id, cascadedLogicalIds: logicalIds.filter((id) => id !== m.logical_id), invalidated };
  });
}

export async function listErasures(db: Db, principal: Principal, agentId: string) {
  requirePermission(principal, "admin");
  await getAgent(db, principal, agentId);
  const { rows } = await db.query(
    `SELECT id, logical_id, reason, requested_by, cascaded_logical_ids, invalidated, created_at FROM memory_erasures
      WHERE tenant_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT 200`, [principal.tenantId, agentId]);
  return rows;
}

export const ERASURE_LIMITS = "Erasure is not applied to database backups, encrypted off-site copies, provider-side logs, or content previously sent to model providers.";
export { AppError };
