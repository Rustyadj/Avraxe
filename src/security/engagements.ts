/**
 * Authorized security assessments.
 *
 * An engagement is an owner's explicit, time-boxed authorization for one agent to assess a
 * written scope (host patterns, exclusions prefixed "!"). Enforcement is layered:
 *  - only an owner (tenant-wide, admin) creates, closes or revokes an engagement;
 *  - commands run only while the engagement is active and inside its window, in a "kali"
 *    sandbox whose egress credential is bound to the scope (the proxy refuses other hosts,
 *    and the scope cannot be widened without the broker's key);
 *  - every command is recorded with a digest of its output;
 *  - a finding must name an in-scope target and is confirmed or rejected by a principal other
 *    than its reporter (the database enforces this too). Only confirmed findings become memory.
 */
import { createHash } from "node:crypto";
import { getAgent } from "../agents/agents.ts";
import { withTransaction, type Db, type Queryable } from "../db/pool.ts";
import { AppError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { observe } from "../memory/memory.ts";
import type { SandboxClient } from "../sandbox/client.ts";
import { parseEgressScope, scopeAllows } from "../sandbox/policy.ts";
import { instant, text, uuid } from "../validate.ts";

export type Engagement = {
  id: string; agent_id: string; title: string; scope: string[]; rules_of_engagement: string;
  authorization_reference: string; authorized_by: string; starts_at: Date; ends_at: Date;
  status: "active" | "closed" | "revoked"; closed_by: string | null; closed_at: Date | null; created_at: Date;
};
export type Finding = {
  id: string; engagement_id: string; reported_by: string; title: string; severity: Severity; target: string;
  description: string; evidence: string; activity_ids: string[]; status: "reported" | "confirmed" | "rejected";
  verified_by: string | null; verification_evidence: string | null; verified_at: Date | null; memory_id: string | null; created_at: Date;
};
type Severity = "info" | "low" | "medium" | "high" | "critical";
const SEVERITIES: readonly Severity[] = ["info", "low", "medium", "high", "critical"];
const MAX_WINDOW_MS = 30 * 24 * 3600 * 1000;

/** Where assessment commands run. The container implementation uses the sandbox broker. */
export interface AssessmentRunner {
  run(scope: { tenantId: string; agentId: string; engagementId: string; egressScope: string[] }, command: string, signal?: AbortSignal):
    Promise<{ sessionId: string; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;
}

export function kaliAssessments(broker: SandboxClient): AssessmentRunner {
  return {
    async run({ tenantId, agentId, engagementId, egressScope }, command, signal) {
      const session = await broker.openSession({
        tenantId, agentId, workspace: "sec-" + engagementId.replaceAll("-", "").slice(0, 24), profile: "kali",
        network: "egress", egressScope, ttlSeconds: 1800, reuse: true, memoryMb: 1024, cpus: 1,
      });
      // The broker must confirm the exact scope it bound, or nothing runs.
      if (session.profile !== "kali" || session.network !== "egress" ||
          JSON.stringify(session.egressScope) !== JSON.stringify(egressScope)) {
        throw new AppError(502, "ASSESSMENT_SCOPE_UNCONFIRMED", "The sandbox did not confirm the engagement scope");
      }
      const r = await broker.exec(tenantId, session.sessionId, {
        argv: ["bash", "-c", 'exec bash -c "$AVRAXE_ASSESSMENT_COMMAND"'], env: { AVRAXE_ASSESSMENT_COMMAND: command },
        timeoutMs: 300_000, maxOutputBytes: 1024 * 1024,
      }, signal);
      return { sessionId: session.sessionId, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut };
    },
  };
}

const COLUMNS = `id, agent_id, title, scope, rules_of_engagement, authorization_reference, authorized_by, starts_at, ends_at,
  status, closed_by, closed_at, created_at`;
const FINDING_COLUMNS = `id, engagement_id, reported_by, title, severity, target, description, evidence, activity_ids::text[] AS activity_ids,
  status, verified_by, verification_evidence, verified_at, memory_id, created_at`;

function ownerOnly(principal: Principal) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
}

/** The engagement's own agent (bound credential) or a tenant-wide writer may act within it. */
function mayAct(principal: Principal, engagement: Engagement) {
  requirePermission(principal, "write");
  if (principal.agentId && principal.agentId !== engagement.agent_id) throw forbidden();
}

export async function createEngagement(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>) {
  ownerOnly(principal);
  await getAgent(db, principal, agentId);
  let scope: string[];
  try { scope = parseEgressScope(body.scope); } catch (error) { throw badRequest((error as Error).message); }
  const startsAt = instant(body.startsAt, "startsAt") ?? new Date();
  const endsAt = instant(body.endsAt, "endsAt");
  if (!endsAt || endsAt <= startsAt || endsAt.getTime() - startsAt.getTime() > MAX_WINDOW_MS) {
    throw badRequest("endsAt must be after startsAt and at most 30 days later");
  }
  if (endsAt.getTime() <= Date.now()) throw badRequest("The engagement window has already ended");
  return withTransaction(db, async (q) => {
    const row = (await q.query<Engagement>(`INSERT INTO security_engagements
        (tenant_id, agent_id, title, scope, rules_of_engagement, authorization_reference, authorized_by, starts_at, ends_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLUMNS}`, [
      principal.tenantId, agentId, text(body.title, "Title", 200), scope, text(body.rulesOfEngagement, "Rules of engagement", 4000),
      text(body.authorizationReference, "Authorization reference", 500), principal.principalId, startsAt, endsAt,
    ])).rows[0]!;
    await emit(q, principal.tenantId, "security.engagement_created", row.id, {
      agentId, scope, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), authorizedBy: principal.principalId,
    });
    return row;
  });
}

export async function getEngagement(q: Queryable, principal: Principal, id: string): Promise<Engagement> {
  requirePermission(principal, "read");
  const row = (await q.query<Engagement>(`SELECT ${COLUMNS} FROM security_engagements WHERE tenant_id = $1 AND id = $2`,
    [principal.tenantId, uuid(id, "Engagement")])).rows[0];
  if (!row || (principal.agentId && principal.agentId !== row.agent_id)) throw notFound("Engagement");
  return row;
}

export async function listEngagements(q: Queryable, principal: Principal) {
  requirePermission(principal, "read");
  return (await q.query<Engagement>(`SELECT ${COLUMNS} FROM security_engagements WHERE tenant_id = $1
     AND ($2::uuid IS NULL OR agent_id = $2) ORDER BY created_at DESC LIMIT 200`, [principal.tenantId, principal.agentId ?? null])).rows;
}

export async function closeEngagement(db: Db, principal: Principal, id: string, revoke: boolean) {
  ownerOnly(principal);
  return withTransaction(db, async (q) => {
    const row = (await q.query<Engagement>(`UPDATE security_engagements SET status = $3, closed_by = $4, closed_at = clock_timestamp()
       WHERE tenant_id = $1 AND id = $2 AND status = 'active' RETURNING ${COLUMNS}`,
      [principal.tenantId, uuid(id, "Engagement"), revoke ? "revoked" : "closed", principal.principalId])).rows[0];
    if (!row) throw conflict("The engagement is not active");
    await emit(q, principal.tenantId, revoke ? "security.engagement_revoked" : "security.engagement_closed", row.id, { by: principal.principalId });
    return row;
  });
}

function requireActive(e: Engagement, now = Date.now()) {
  if (e.status !== "active") throw new AppError(403, "ENGAGEMENT_NOT_ACTIVE", `The engagement is ${e.status}`);
  if (now < e.starts_at.getTime()) throw new AppError(403, "ENGAGEMENT_NOT_STARTED", "The engagement window has not started");
  if (now >= e.ends_at.getTime()) throw new AppError(403, "ENGAGEMENT_EXPIRED", "The engagement window has ended");
}

const excerpt = (s: string) => (s.length <= 4000 ? s : s.slice(0, 1990) + "\n…\n" + s.slice(-1990));

export async function runAssessmentCommand(db: Db, principal: Principal, id: string, commandValue: unknown, runner?: AssessmentRunner, signal?: AbortSignal) {
  const engagement = await getEngagement(db, principal, id);
  mayAct(principal, engagement);
  requireActive(engagement);
  if (!runner) throw new AppError(503, "ASSESSMENT_RUNNER_UNAVAILABLE", "No assessment workstation is configured");
  const command = text(commandValue, "Command", 4000);
  const startedAt = new Date();
  const result = await runner.run({ tenantId: principal.tenantId, agentId: engagement.agent_id, engagementId: engagement.id,
    egressScope: engagement.scope }, command, signal);
  const output = result.stdout + (result.stderr ? `\n[stderr]\n${result.stderr}` : "");
  const activity = (await db.query<{ id: string }>(`INSERT INTO security_activity
      (tenant_id, engagement_id, principal_id, session_id, command, exit_code, output_sha256, output_excerpt, started_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text`, [
    principal.tenantId, engagement.id, principal.principalId, result.sessionId, command, result.exitCode,
    createHash("sha256").update(output).digest("hex"), excerpt(output), startedAt,
  ])).rows[0]!;
  return { activityId: activity.id, exitCode: result.exitCode, timedOut: result.timedOut, stdout: result.stdout, stderr: result.stderr };
}

function targetHost(target: string): string {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`).hostname;
  } catch {
    throw badRequest("Target must be a host or URL");
  }
}

export async function reportFinding(db: Db, principal: Principal, id: string, body: Record<string, unknown>) {
  const engagement = await getEngagement(db, principal, id);
  mayAct(principal, engagement);
  requireActive(engagement);
  const target = text(body.target, "Target", 300);
  if (!scopeAllows(targetHost(target), engagement.scope)) throw new AppError(403, "OUT_OF_SCOPE", "The target is outside the engagement scope");
  const severity = body.severity as Severity;
  if (!SEVERITIES.includes(severity)) throw badRequest("Severity must be info, low, medium, high or critical");
  const activityIds = Array.isArray(body.activityIds) ? body.activityIds.map((v) => String(v)) : [];
  if (activityIds.length > 50 || activityIds.some((v) => !/^[1-9][0-9]{0,18}$/.test(v))) throw badRequest("activityIds must be activity ids");
  return withTransaction(db, async (q) => {
    if (activityIds.length) {
      const found = (await q.query(`SELECT 1 FROM security_activity WHERE tenant_id = $1 AND engagement_id = $2 AND id = ANY($3::bigint[])`,
        [principal.tenantId, engagement.id, activityIds])).rowCount;
      if (found !== new Set(activityIds).size) throw badRequest("Every cited activity must belong to this engagement");
    }
    const row = (await q.query<Finding>(`INSERT INTO security_findings
        (tenant_id, engagement_id, reported_by, title, severity, target, description, evidence, activity_ids)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint[]) RETURNING ${FINDING_COLUMNS}`, [
      principal.tenantId, engagement.id, principal.principalId, text(body.title, "Title", 200), severity, target,
      text(body.description, "Description", 8000), text(body.evidence, "Evidence", 20000), activityIds,
    ])).rows[0]!;
    await emit(q, principal.tenantId, "security.finding_reported", row.id, { engagementId: engagement.id, severity, target });
    return row;
  });
}

/**
 * Independent verification. The verifier must not be the reporter and must supply their own
 * evidence. Confirmed findings are recorded as a semantic memory of the engagement's agent, so
 * later assessments can reuse them; rejected ones are kept for the report but not remembered.
 */
export async function verifyFinding(db: Db, principal: Principal, id: string, findingId: string, body: Record<string, unknown>) {
  const engagement = await getEngagement(db, principal, id);
  mayAct(principal, engagement);
  const verdict = body.verdict;
  if (verdict !== "confirmed" && verdict !== "rejected") throw badRequest("verdict must be confirmed or rejected");
  const evidence = text(body.evidence, "Verification evidence", 20000);
  return withTransaction(db, async (q) => {
    const finding = (await q.query<Finding>(`SELECT ${FINDING_COLUMNS} FROM security_findings
       WHERE tenant_id = $1 AND engagement_id = $2 AND id = $3 FOR UPDATE`, [principal.tenantId, engagement.id, uuid(findingId, "Finding")])).rows[0];
    if (!finding) throw notFound("Finding");
    if (finding.status !== "reported") throw conflict("The finding was already verified");
    if (finding.reported_by === principal.principalId) {
      throw new AppError(403, "INDEPENDENT_VERIFICATION_REQUIRED", "A finding must be verified by a principal other than its reporter");
    }
    let memoryId: string | null = null;
    if (verdict === "confirmed") {
      const memory = await observe(db, principal, engagement.agent_id, {
        kind: "semantic",
        source: `security-engagement:${engagement.id}`,
        content: `Confirmed ${finding.severity} security finding on ${finding.target} (engagement "${engagement.title}"): ${finding.title}. ${finding.description}`,
      });
      memoryId = memory.id;
    }
    const row = (await q.query<Finding>(`UPDATE security_findings SET status = $4, verified_by = $5, verification_evidence = $6,
        verified_at = clock_timestamp(), memory_id = $7 WHERE tenant_id = $1 AND engagement_id = $2 AND id = $3 RETURNING ${FINDING_COLUMNS}`,
      [principal.tenantId, engagement.id, finding.id, verdict, principal.principalId, evidence, memoryId])).rows[0]!;
    await emit(q, principal.tenantId, "security.finding_verified", row.id, { engagementId: engagement.id, verdict, verifiedBy: principal.principalId });
    return row;
  });
}

/**
 * The engagement report: authorization, scope, findings by status, the activity log summary,
 * and the model usage the engagement's agent incurred during its window (from recorded task
 * usage; cost is null where no provider price was configured, never estimated here).
 */
export async function engagementReport(q: Queryable, principal: Principal, id: string) {
  const engagement = await getEngagement(q, principal, id);
  const findings = (await q.query<Finding>(`SELECT ${FINDING_COLUMNS} FROM security_findings WHERE tenant_id = $1 AND engagement_id = $2
     ORDER BY array_position(ARRAY['critical','high','medium','low','info'], severity), created_at`, [principal.tenantId, engagement.id])).rows;
  const activity = (await q.query<{ commands: number; first: Date | null; last: Date | null }>(`SELECT count(*)::int AS commands,
      min(started_at) AS first, max(finished_at) AS last FROM security_activity WHERE tenant_id = $1 AND engagement_id = $2`,
    [principal.tenantId, engagement.id])).rows[0]!;
  const until = engagement.closed_at && engagement.closed_at < engagement.ends_at ? engagement.closed_at : engagement.ends_at;
  const usage = (await q.query<{ tasks: number; input_tokens: string | null; output_tokens: string | null; cost_usd: string | null; unpriced: number }>(
    `SELECT count(*)::int AS tasks, sum(input_tokens)::text AS input_tokens, sum(output_tokens)::text AS output_tokens,
            sum(cost_usd)::text AS cost_usd, count(*) FILTER (WHERE cost_usd IS NULL)::int AS unpriced
       FROM tasks WHERE tenant_id = $1 AND agent_id = $2 AND created_at >= $3 AND created_at < $4`,
    [principal.tenantId, engagement.agent_id, engagement.starts_at, until])).rows[0]!;
  const byStatus = (s: Finding["status"]) => findings.filter((f) => f.status === s);
  return {
    engagement,
    summary: {
      confirmed: byStatus("confirmed").length, rejected: byStatus("rejected").length, unverified: byStatus("reported").length,
      commands: activity.commands, firstActivity: activity.first, lastActivity: activity.last,
    },
    // Only independently confirmed findings are presented as findings; unverified ones are listed separately.
    confirmed: byStatus("confirmed"), unverified: byStatus("reported"), rejected: byStatus("rejected"),
    usage: {
      tasks: usage.tasks, inputTokens: usage.input_tokens === null ? null : Number(usage.input_tokens),
      outputTokens: usage.output_tokens === null ? null : Number(usage.output_tokens),
      costUsd: usage.cost_usd === null ? null : Number(usage.cost_usd), tasksWithoutPrice: usage.unpriced,
    },
  };
}

export async function listActivity(q: Queryable, principal: Principal, id: string) {
  const engagement = await getEngagement(q, principal, id);
  return (await q.query(`SELECT id::text, principal_id, command, exit_code, output_sha256, output_excerpt, started_at, finished_at
     FROM security_activity WHERE tenant_id = $1 AND engagement_id = $2 ORDER BY id DESC LIMIT 500`, [principal.tenantId, engagement.id])).rows;
}
