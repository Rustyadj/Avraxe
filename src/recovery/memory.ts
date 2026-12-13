import type { Db, Queryable } from "../db/pool.ts";
import type { Principal } from "../identity/principals.ts";
import { observe } from "../memory/memory.ts";
import { AppError, forbidden } from "../errors.ts";

const authority = `
  JOIN agents a ON a.tenant_id=t.tenant_id AND a.id=t.agent_id AND a.enabled
  JOIN principals p ON p.tenant_id=t.tenant_id AND p.id=t.requested_by AND p.enabled AND p.role IN ('owner','operator')
    AND (p.agent_id IS NULL OR p.agent_id=t.agent_id)
`;
const active = `EXISTS (SELECT 1 FROM api_tokens k WHERE k.principal_id=p.id AND k.revoked_at IS NULL
  AND (k.expires_at IS NULL OR k.expires_at>clock_timestamp()))`;

/** Materialize only independently verified recovery into the executor's private memory. */
export async function consolidateRecoveries(db: Db) {
  const { rows } = await db.query<{
    id: string; tenant_id: string; agent_id: string; requested_by: string;
    capability: string; approach: string; verifier: string;
  }>(`SELECT t.id,t.tenant_id,t.agent_id,t.requested_by,t.input#>>'{operation,capability}' AS capability,
      e.approach,e.verifier
    FROM tasks t ${authority}
    JOIN operation_evidence e ON e.task_id=t.id AND e.id=t.verified_evidence_id
    WHERE t.kind='operation' AND t.recovery_consolidated_at IS NULL AND ${active}
      AND EXISTS (SELECT 1 FROM operation_history h WHERE h.task_id=t.id AND h.event IN
        ('attempt_failed','research_retry_scheduled','worker_interrupted','capability_retry_scheduled'))
    ORDER BY t.finished_at,t.id LIMIT 20`);
  let consolidated = 0;
  for (const row of rows) {
    const principal: Principal = {
      tenantId: row.tenant_id, agentId: row.agent_id, principalId: row.requested_by, name: "recovery worker", role: "operator",
    };
    const key = `operation:${row.id}:verified-recovery`;
    const authorize = async (q: Queryable) => {
      const allowed = await q.query(`SELECT 1 FROM tasks t ${authority}
        WHERE t.tenant_id=$1 AND t.id=$2 AND t.agent_id=$3 AND ${active}`, [row.tenant_id, row.id, row.agent_id]);
      if (!allowed.rowCount) throw forbidden();
    };
    try {
      await observe(db, principal, row.agent_id, {
        content: `Verified recovery for ${row.capability}. Recheck the current grant and prerequisites, then consider ${row.approach}. Verify the result with ${row.verifier}. The source operation records the exact target, earlier attempts and proof.`,
        source: `operation:${row.id}`, kind: "procedural", scope: "agent", factKey: key, idempotencyKey: key,
      }, null, authorize);
    } catch (error) {
      if (error instanceof AppError && [403, 404].includes(error.status)) continue;
      throw error;
    }
    const updated = await db.query(`UPDATE tasks SET recovery_consolidated_at=clock_timestamp()
      WHERE tenant_id=$1 AND id=$2 AND recovery_consolidated_at IS NULL`, [row.tenant_id, row.id]);
    consolidated += updated.rowCount ?? 0;
  }
  return consolidated;
}
