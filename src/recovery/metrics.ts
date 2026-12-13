import type { Queryable } from "../db/pool.ts";
import { getAgent } from "../agents/agents.ts";
import type { Principal } from "../identity/principals.ts";

const rate = (count: number, total: number) => total ? count / total : null;

/** Use terminal runs within a fixed window. A verified step alone earns partial credit. */
export async function recoveryMetrics(q: Queryable, principal: Principal, agentId: string) {
  await getAgent(q, principal, agentId);
  const { rows } = await q.query<{
    operations: number; recovery_cases: number; recovered: number; preventable: number; repeated: number;
    recovery_attempts: number | null; latency_ms: number | null; reused: number; unnecessary: number;
    objectives: number; complete: number; partial: number;
  }>(`
    WITH history AS (
      SELECT t.id,t.status,t.finished_at,t.input#>>'{operation,capability}' AS capability,
        coalesce(t.input#>>'{operation,parameters,target}',t.input#>>'{operation,parameters,collection}') AS subject,
        h.event,h.approach,h.detail,h.recorded_at
      FROM tasks t JOIN operation_history h ON h.task_id=t.id
      WHERE t.tenant_id=$1 AND t.agent_id=$2 AND t.kind='operation' AND t.status IN ('succeeded','failed')
        AND t.finished_at >= statement_timestamp() - interval '30 days'
    ), first_failures AS (
      SELECT DISTINCT ON (id) id,capability,subject,finished_at,detail->>'code' AS code,recorded_at
      FROM history WHERE event IN ('attempt_failed','blocked','kernel_failed','approach_researched')
        AND detail->>'recoverable'='true'
      ORDER BY id,recorded_at
    ), runs AS (
      SELECT h.id,h.status,
        count(*) FILTER (WHERE h.event='attempt_started' AND h.recorded_at>f.recorded_at) AS retries,
        bool_or(h.event='attempt_started' AND h.detail->>'learnedStrategy'='true') AS reuse,
        bool_or(h.event IN ('blocked','kernel_failed') AND h.detail->>'classification'='unnecessary_abandonment') AS abandonment,
        bool_or(h.event IN ('blocked','kernel_failed') AND h.detail->>'classification' IN
          ('unnecessary_abandonment','misunderstood_intent','incorrect_capability_assumption')) AS preventable,
        extract(epoch FROM max(h.finished_at)-f.recorded_at)*1000 AS latency,
        f.code AS failure,
        EXISTS (SELECT 1 FROM first_failures prior WHERE prior.capability=f.capability
          AND prior.subject IS NOT DISTINCT FROM f.subject AND prior.code=f.code AND prior.finished_at<f.finished_at) AS repeated
      FROM history h LEFT JOIN first_failures f ON f.id=h.id
      GROUP BY h.id,h.status,f.recorded_at,f.code,f.capability,f.subject,f.finished_at
    ), objectives AS (
      SELECT o.stage, EXISTS (SELECT 1 FROM objective_steps s JOIN tasks t ON t.tenant_id=s.tenant_id AND t.id=s.task_id
        WHERE s.tenant_id=o.tenant_id AND s.objective_id=o.id AND t.verified_evidence_id IS NOT NULL) AS has_proof
      FROM agent_objectives o WHERE o.tenant_id=$1 AND o.planner_id=$2
        AND o.stage IN ('VERIFIED_COMPLETE','BLOCKED','AWAITING_AUTHORIZATION')
        AND o.updated_at >= statement_timestamp() - interval '30 days'
    )
    SELECT count(*)::int AS operations,
      count(*) FILTER (WHERE failure IS NOT NULL)::int AS recovery_cases,
      count(*) FILTER (WHERE failure IS NOT NULL AND status='succeeded')::int AS recovered,
      count(*) FILTER (WHERE preventable)::int AS preventable,
      count(*) FILTER (WHERE repeated)::int AS repeated,
      avg(retries) FILTER (WHERE failure IS NOT NULL)::float8 AS recovery_attempts,
      avg(latency) FILTER (WHERE failure IS NOT NULL AND status='succeeded')::float8 AS latency_ms,
      count(*) FILTER (WHERE reuse AND status='succeeded')::int AS reused,
      count(*) FILTER (WHERE abandonment)::int AS unnecessary,
      (SELECT count(*)::int FROM objectives) AS objectives,
      (SELECT count(*)::int FROM objectives WHERE stage='VERIFIED_COMPLETE') AS complete,
      (SELECT count(*)::int FROM objectives WHERE stage<>'VERIFIED_COMPLETE' AND has_proof) AS partial
    FROM runs`, [principal.tenantId, agentId]);
  const counts = rows[0]!;
  // Provider resilience: chat tasks the owner's fallback models served after a technical failure.
  // (A task whose every candidate failed has no output; it counts among its failures, not here.)
  const fallback = (await q.query<{ served: number }>(`
    SELECT count(*)::int AS served FROM tasks WHERE tenant_id=$1 AND agent_id=$2 AND status='succeeded'
       AND output ? 'modelFallback' AND finished_at >= statement_timestamp() - interval '30 days'`, [principal.tenantId, agentId])).rows[0]!;
  return {
    windowDays: 30,
    counts,
    unnecessaryRefusalRate: rate(counts.unnecessary, counts.operations),
    preventableFailureRate: rate(counts.preventable, counts.operations),
    recoverySuccessRate: rate(counts.recovered, counts.recovery_cases),
    objectiveCompletionRate: rate(counts.complete, counts.objectives),
    partialCompletionRate: rate(counts.partial, counts.objectives),
    repeatedFailureRate: rate(counts.repeated, counts.recovery_cases),
    averageRecoveryAttempts: counts.recovery_attempts,
    averageRecoveryLatencyMs: counts.latency_ms,
    successfulStrategyReuse: counts.reused,
    tasksServedByFallbackModel: fallback.served,
  };
}
