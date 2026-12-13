import type { Db } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { emit } from "../events/outbox.ts";
import { staleAgents, updateAwareness } from "./awareness.ts";
import { decayAgent } from "./decay.ts";
import { dreamAgent } from "./dream.ts";
import { pumpEvents } from "./events.ts";
import { backfillEventTimes } from "./event-times.ts";
import { processIngestion } from "./ingestion.ts";

export interface CognitionOptions {
  /** Seconds between dreams for each agent. */
  dreamIntervalSeconds?: number;
  decayIntervalSeconds?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

/**
 * One cognitive cycle. Safe to run from several workers at once: the pump is
 * serialized by an advisory lock, ingestion items and cognitive runs are
 * leased, and awareness updates lock per agent.
 */
export async function cognitiveTick(db: Db, workerId: string, options: CognitionOptions = {}) {
  const stats: Record<string, number> = {};
  stats.events = 0;
  for (let i = 0; i < 10; i++) {
    const n = await pumpEvents(db);
    stats.events += n;
    if (n < 200) break;
  }
  stats.ingested = await processIngestion(db);
  stats.eventTimes = await backfillEventTimes(db);
  stats.awareness = 0;
  for (const a of await staleAgents(db)) stats.awareness += await updateAwareness(db, a.tenant_id, a.agent_id);
  await ensureSchedules(db, options);
  stats.runs = await runDue(db, workerId, options);
  return stats;
}

async function ensureSchedules(db: Db, o: CognitionOptions) {
  await db.query(
    `INSERT INTO cognitive_schedules (tenant_id, agent_id, kind, interval_seconds, next_run_at)
     SELECT a.tenant_id, a.id, k.kind, k.seconds, clock_timestamp() + (k.seconds || ' seconds')::interval * random()
       FROM agents a CROSS JOIN (VALUES ('dream', $1::int), ('decay', $2::int)) k(kind, seconds)
      WHERE a.enabled ON CONFLICT DO NOTHING`,
    [o.dreamIntervalSeconds ?? 3600, o.decayIntervalSeconds ?? 21600]);
}

/** Claim one due schedule, run it under a lease, record the run. */
export async function runDue(db: Db, workerId: string, o: CognitionOptions = {}, max = 4, target?: { tenantId: string; agentId: string; kind: "dream" | "decay" }): Promise<number> {
  let ran = 0;
  for (; ran < max; ran++) {
    const claimed = await withTransaction(db, async (tx) => {
      await tx.query(`UPDATE cognitive_runs SET status='failed', finished_at=clock_timestamp(), error='lease expired', lease_until=NULL
        WHERE status='running' AND lease_until<=clock_timestamp()`);
      const due = (await tx.query<{ tenant_id: string; agent_id: string; kind: "dream" | "decay"; watermark: Date | null; interval_seconds: number }>(
        `SELECT tenant_id, agent_id, kind, watermark, interval_seconds FROM cognitive_schedules
          WHERE enabled AND next_run_at <= clock_timestamp()
            AND ($1::uuid IS NULL OR tenant_id=$1 AND agent_id=$2 AND kind=$3)
            AND NOT EXISTS (SELECT 1 FROM cognitive_runs r WHERE r.tenant_id=cognitive_schedules.tenant_id
              AND r.agent_id=cognitive_schedules.agent_id AND r.kind=cognitive_schedules.kind AND r.status='running')
          ORDER BY next_run_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [target?.tenantId ?? null, target?.agentId ?? null, target?.kind ?? null])).rows[0];
      if (!due) return null;
      const run = (await tx.query<{ id: string; now: Date }>(
        `INSERT INTO cognitive_runs (tenant_id, agent_id, kind, status, worker, lease_until)
         VALUES ($1, $2, $3, 'running', $4, clock_timestamp() + interval '10 minutes')
         ON CONFLICT DO NOTHING RETURNING id, started_at AS now`, [due.tenant_id, due.agent_id, due.kind, workerId])).rows[0];
      if (!run) return null;
      await tx.query(
        `UPDATE cognitive_schedules SET next_run_at = clock_timestamp() + (interval_seconds || ' seconds')::interval
          WHERE tenant_id = $1 AND agent_id = $2 AND kind = $3`, [due.tenant_id, due.agent_id, due.kind]);
      return { ...due, runId: run.id, now: run.now };
    });
    if (!claimed) break;
    try {
      const stats = await withTransaction(db, async (tx) => {
        const fenced = await tx.query(`SELECT id FROM cognitive_runs WHERE id=$1 AND worker=$2
          AND status='running' AND lease_until>clock_timestamp() FOR UPDATE`, [claimed.runId, workerId]);
        if (fenced.rowCount !== 1) return null;
        const result = claimed.kind === "dream"
          ? await dreamAgent(tx, claimed.tenant_id, claimed.agent_id, claimed.watermark, claimed.now)
          : await decayAgent(tx, claimed.tenant_id, claimed.agent_id);
        if (claimed.kind === "dream") {
          await tx.query("UPDATE cognitive_schedules SET watermark = $4 WHERE tenant_id = $1 AND agent_id = $2 AND kind = $3",
            [claimed.tenant_id, claimed.agent_id, "dream", claimed.now]);
        }
        await tx.query("UPDATE cognitive_runs SET status = 'completed', finished_at = clock_timestamp(), lease_until = NULL, stats = $2 WHERE id = $1",
          [claimed.runId, JSON.stringify(result)]);
        await emit(tx, claimed.tenant_id, claimed.kind === "dream" ? "cognition.dreamed" : "cognition.decayed", claimed.runId, { agentId: claimed.agent_id, ...result });
        return result;
      });
      if (stats) o.log?.(`cognitive ${claimed.kind} completed`, { agentId: claimed.agent_id, ...stats });
    } catch (error) {
      await db.query("UPDATE cognitive_runs SET status = 'failed', finished_at = clock_timestamp(), lease_until = NULL, error = $2 WHERE id = $1",
        [claimed.runId, String(error instanceof Error ? error.message : error).slice(0, 1000)]);
      o.log?.(`cognitive ${claimed.kind} failed`, { agentId: claimed.agent_id, error: String(error) });
    }
  }
  return ran;
}

/** Owner-triggered immediate run (also used by tests and the console). */
export async function runNow(db: Db, tenantId: string, agentId: string, kind: "dream" | "decay", workerId = "api") {
  await db.query(
    `INSERT INTO cognitive_schedules (tenant_id, agent_id, kind, interval_seconds, next_run_at) VALUES ($1, $2, $3, $4, clock_timestamp())
     ON CONFLICT (tenant_id, agent_id, kind) DO UPDATE SET next_run_at = clock_timestamp()`,
    [tenantId, agentId, kind, kind === "dream" ? 3600 : 21600]);
  // Bring the event log and ingestion current first so the run sees recent experience.
  for (let batch = 0; batch < 10 && (await pumpEvents(db)) === 200; batch++) {}
  for (let batch = 0; batch < 6 && (await processIngestion(db)) > 0; batch++) {}
  await runDue(db, workerId, {}, 1, { tenantId, agentId, kind });
  await pumpEvents(db);
  const { rows } = await db.query(
    "SELECT id, kind, status, stats, error, started_at, finished_at FROM cognitive_runs WHERE tenant_id = $1 AND agent_id = $2 AND kind = $3 ORDER BY started_at DESC LIMIT 1",
    [tenantId, agentId, kind]);
  return rows[0];
}
