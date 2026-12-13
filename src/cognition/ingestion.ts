import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, forbidden } from "../errors.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { object, optionalText, text } from "../validate.ts";
import { enqueueIngestion } from "./events.ts";
import { isImperative, isPreference, scanInjection, scanSensitive } from "./guards.ts";
import { ensureState, insertMemory, isErased, reinforce, trustOfRole, type CognitiveKind, type Epistemic, type Trust, type DependencyRelation } from "./store.ts";
import { clip, contentHash, sentences, similarity, terms } from "./text.ts";

/**
 * Automatic memory ingestion. Each queue item is turned into candidate
 * memories by a deterministic extractor for its source kind, then every
 * candidate passes the same governed gates:
 *
 *   sensitive-data scan → poisoning scan → erasure tombstones → evidence
 *   validation → deduplication (exact, then near-duplicate) → write.
 *
 * Model output is never stored as fact: an assistant answer only appears in
 * the episodic record of the exchange. Only owner-origin imperatives become
 * instructions; the database enforces the same rule.
 */

export interface Candidate {
  content: string;
  kind: CognitiveKind;
  epistemic: Epistemic;
  importance: number;
  confidence?: number;
  projectKey?: string | null;
  verifiedTaskId?: string | null;
  sources?: { id: string; relation: DependencyRelation }[];
}

interface Item {
  id: string; tenant_id: string; agent_id: string; source_kind: string; source_ref: string; origin_trust: Trust;
  payload: Record<string, any>; submitted_by: string | null; attempts: number;
}

export const INGEST_KINDS = ["conversation", "tool_execution", "coding_session", "repository_change", "agent_observation"] as const;
const NEAR_DUPLICATE = 0.85;

const projectKeyOf = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.trim()) return null;
  const key = value.trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\.git$/, "").replace(/[^a-z0-9._/:-]+/g, "-").slice(0, 200);
  return /^[a-z0-9]/.test(key) ? key : null;
};

async function verifiedTask(q: Queryable, tenantId: string, taskId: unknown): Promise<{ id: string; capability: string | null; approach: string; verifier: string } | null> {
  if (typeof taskId !== "string") return null;
  const { rows } = await q.query<{ id: string; capability: string | null; approach: string; verifier: string }>(
    `SELECT t.id, t.input#>>'{operation,capability}' AS capability, e.approach, e.verifier
       FROM tasks t JOIN operation_evidence e ON e.task_id = t.id AND e.id = t.verified_evidence_id
      WHERE t.tenant_id = $1 AND t.id = $2 AND t.status = 'succeeded' AND t.operation_stage = 'VERIFIED_COMPLETE'`,
    [tenantId, taskId],
  );
  return rows[0] ?? null;
}

/** Deterministic extractors. Throwing marks the item rejected with the reason. */
async function extract(q: Queryable, item: Item): Promise<Candidate[]> {
  const p = item.payload;
  const trusted = item.origin_trust === "owner" || item.origin_trust === "operator";
  switch (item.source_kind) {
    case "conversation": {
      const messages = Array.isArray(p.messages) ? p.messages.filter((m: any) => m && typeof m.content === "string") : [];
      if (!messages.length) throw new Error("conversation has no messages");
      const out: Candidate[] = [];
      const user = messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content));
      const assistant = messages.filter((m: any) => m.role === "assistant").map((m: any) => String(m.content));
      for (const s of user.flatMap(sentences)) {
        if (isPreference(s)) out.push({ content: s, kind: "preference", epistemic: trusted ? "observation" : "claim", importance: 0.7 });
        else if (isImperative(s)) {
          out.push({ content: s, kind: "semantic", epistemic: item.origin_trust === "owner" ? "instruction" : "claim", importance: 0.8 });
        }
      }
      out.push({
        content: clip(`Conversation. User: ${clip(user.join(" "), 600)} | Assistant: ${clip(assistant.join(" "), 600)}`, 1400),
        kind: "episodic", epistemic: "experience", importance: 0.3,
      });
      return out;
    }
    case "tool_execution": {
      const tool = text(p.tool, "tool", 200);
      const ok = p.ok === true;
      const output = clip(String(p.output ?? ""), 800);
      return [{ content: `Tool ${tool} ${ok ? "succeeded" : "failed"}${p.input ? ` for ${clip(String(p.input), 300)}` : ""}${output ? `: ${output}` : ""}`,
        kind: ok ? "episodic" : "failure", epistemic: "observation", importance: ok ? 0.3 : 0.6, projectKey: projectKeyOf(p.project) }];
    }
    case "coding_session": {
      const repo = projectKeyOf(p.repository);
      const commits = Array.isArray(p.commits) ? p.commits.slice(0, 20).map((c: any) => `${String(c.sha ?? "").slice(0, 12)} ${clip(String(c.message ?? ""), 120)}`) : [];
      const summary = text(p.summary, "summary", 2000);
      const tests = p.testsPassed === true ? "tests passed" : p.testsPassed === false ? "tests failed" : "tests not reported";
      const out: Candidate[] = [{
        content: clip(`Coding session on ${repo ?? "unspecified repository"}${p.branch ? `@${p.branch}` : ""}: ${summary}. ${tests}.${commits.length ? ` Commits: ${commits.join("; ")}` : ""}`, 3000),
        kind: "episodic", epistemic: "experience", importance: 0.5, projectKey: repo,
      }];
      if (p.testsPassed === false) out.push({ content: clip(`Failed attempt in ${repo ?? "repository"}: ${summary}`, 1500), kind: "failure", epistemic: "experience", importance: 0.7, projectKey: repo });
      return out;
    }
    case "repository_change": {
      const repo = projectKeyOf(p.repository);
      const files = Array.isArray(p.files) ? p.files.slice(0, 30).map(String) : [];
      return [{ content: clip(`Repository ${repo ?? "change"}: commit ${String(p.commit ?? "").slice(0, 40)} — ${text(p.message, "message", 1000)}${files.length ? ` (files: ${files.join(", ")})` : ""}`, 3000),
        kind: "episodic", epistemic: "observation", importance: 0.35, projectKey: repo }];
    }
    case "agent_observation":
      return [{ content: text(p.content, "content"), kind: p.kind === "semantic" ? "semantic" : "episodic", epistemic: p.hypothesis === true ? "hypothesis" : "observation",
        importance: typeof p.importance === "number" ? Math.min(1, Math.max(0, p.importance)) : 0.4, projectKey: projectKeyOf(p.project) }];
    case "verified_outcome": {
      const v = await verifiedTask(q, item.tenant_id, p.taskId);
      if (!v) throw new Error("no independently verified evidence for this task");
      return [{ content: clip(`Verified outcome (${v.capability ?? "operation"}): ${clip(String(p.objective ?? ""), 600)}. Approach ${v.approach}, independently checked by ${v.verifier}.`, 1500),
        kind: "episodic", epistemic: "verified_fact", importance: 0.6, verifiedTaskId: v.id }];
    }
    case "objective_completed": {
      const v = await verifiedTask(q, item.tenant_id, p.taskId);
      if (!v) throw new Error("objective acceptance has no verified evidence");
      return [{ content: clip(`Objective completed and independently verified: ${String(p.goal ?? "")}`, 1500), kind: "episodic", epistemic: "verified_fact", importance: 0.7, verifiedTaskId: v.id }];
    }
    case "failed_attempt": {
      const what = p.capability ? `capability ${p.capability}` : p.objectiveId ? "objective" : "attempt";
      return [{ content: clip(`Failed ${what}: ${clip(String(p.objective ?? ""), 500)} — ${[p.cause, p.code].filter(Boolean).join(" / ") || "unclassified"}${p.error ? `: ${p.error}` : ""}`, 1500),
        kind: "failure", epistemic: "experience", importance: 0.6 }];
    }
    case "user_correction": {
      const { rows } = await q.query<{ id: string; content: string }>(
        "SELECT id, content FROM memory_versions WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND erased_at IS NULL",
        [item.tenant_id, [p.memoryId, p.predecessorId]],
      );
      const next = rows.find((r) => r.id === p.memoryId);
      const prior = rows.find((r) => r.id === p.predecessorId);
      if (!next || !prior) throw new Error("corrected versions are unavailable");
      return [{ content: clip(`Correction: previously recorded "${clip(prior.content, 400)}"; corrected to "${clip(next.content, 400)}".`, 1200),
        kind: isPreference(next.content) ? "preference" : "semantic", epistemic: trusted ? "observation" : "claim", importance: 0.7,
        sources: [{ id: next.id, relation: "derived_from" }, { id: prior.id, relation: "derived_from" }] }];
    }
    case "experience": {
      const { rows } = await q.query<{ objective: string; outcome: string; success: boolean; evidence: string }>(
        "SELECT objective, outcome, success, evidence FROM experiences WHERE tenant_id = $1 AND id = $2", [item.tenant_id, p.experienceId]);
      const x = rows[0];
      if (!x) throw new Error("experience not found");
      return [{ content: clip(`${x.success ? "Succeeded" : "Failed"}: ${x.objective} — ${x.outcome}. Evidence: ${x.evidence}`, 2000),
        kind: x.success ? "episodic" : "failure", epistemic: "experience", importance: x.success ? 0.4 : 0.6 }];
    }
  }
  throw new Error(`unsupported source kind ${item.source_kind}`);
}

type Decision = { content: string; outcome: "written" | "duplicate" | "near_duplicate" | "erased" | "redacted" | "quarantined"; memoryId?: string; detail?: unknown };

async function admit(tx: Queryable, item: Item, c: Candidate): Promise<Decision> {
  const sensitive = scanSensitive(c.content);
  if (sensitive.findings.some((f) => f.severity === "block")) {
    return { content: "[withheld]", outcome: "quarantined", detail: { sensitive: sensitive.findings.map((f) => f.type) } };
  }
  const content = sensitive.redacted;
  const redactions = sensitive.findings.map((f) => f.type);
  const injection = item.origin_trust === "owner" ? [] : scanInjection(content);
  // Untrusted imperatives are never instructions (also enforced by a CHECK constraint).
  const epistemic: Epistemic = c.epistemic === "instruction" && item.origin_trust !== "owner" ? "claim" : c.epistemic;
  if (await isErased(tx, item.tenant_id, content)) return { content: clip(content, 80), outcome: "erased" };

  // Each verified outcome is distinct evidence, even when its wording repeats an earlier one.
  if (c.verifiedTaskId) return write(tx, item, c, content, epistemic, redactions);
  const hash = contentHash(content);
  const near = await tx.query<{ id: string; logical_id: string; content: string }>(
    `SELECT id, logical_id, content FROM memory_versions
      WHERE tenant_id = $1 AND agent_id = $2 AND recorded_to IS NULL AND erased_at IS NULL AND kind = $3::memory_kind
      ORDER BY recorded_from DESC LIMIT 300`,
    [item.tenant_id, item.agent_id, c.kind],
  );
  const candidateTerms = terms(content);
  for (const prior of near.rows) {
    if (contentHash(prior.content) === hash) {
      await reinforce(tx, item.tenant_id, item.agent_id, prior.logical_id);
      return { content: clip(content, 80), outcome: "duplicate", memoryId: prior.id };
    }
  }
  if (!injection.length && c.kind !== "failure") {
    for (const prior of near.rows) {
      if (similarity(candidateTerms, prior.content) >= NEAR_DUPLICATE) {
        await reinforce(tx, item.tenant_id, item.agent_id, prior.logical_id);
        return { content: clip(content, 80), outcome: "near_duplicate", memoryId: prior.id };
      }
    }
  }
  return write(tx, item, c, content, epistemic, redactions, injection);
}

async function write(tx: Queryable, item: Item, c: Candidate, content: string, epistemic: Epistemic, redactions: string[], injection: string[] = []): Promise<Decision> {
  const row = await insertMemory(tx, {
    tenantId: item.tenant_id, agentId: item.agent_id, content, source: `${item.source_kind}:${item.source_ref}`,
    kind: c.kind, epistemic: injection.length ? "claim" : epistemic, originTrust: item.origin_trust, importance: c.importance,
    confidence: c.confidence ?? null, projectKey: c.projectKey ?? null, verifiedTaskId: c.verifiedTaskId ?? null,
    recordedBy: item.submitted_by, sources: c.sources, reason: `Automatic ingestion (${item.source_kind})`,
  });
  if (injection.length) {
    await tx.query(
      `UPDATE memory_state SET quarantined_at = clock_timestamp(), quarantine_reason = $3, updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND logical_id = $2`,
      [item.tenant_id, row.logical_id, `possible instruction injection from ${item.origin_trust} content`],
    );
    return { content: clip(content, 80), outcome: "quarantined", memoryId: row.id, detail: { injection } };
  }
  return { content: clip(content, 80), outcome: redactions.length ? "redacted" : "written", memoryId: row.id, ...(redactions.length ? { detail: { redactions } } : {}) };
}

/** Claim and process up to `batch` queue items. Returns how many were settled. */
export async function processIngestion(db: Db, batch = 20): Promise<number> {
  const claimed = await db.query<Item>(
    `UPDATE memory_ingestion SET status = 'processing', lease_until = clock_timestamp() + interval '2 minutes', attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM memory_ingestion
         WHERE (status = 'pending' OR (status = 'processing' AND lease_until < clock_timestamp())) AND attempts < 5
         ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING id, tenant_id, agent_id, source_kind, source_ref, origin_trust, payload, submitted_by, attempts`,
    [batch],
  );
  let settled = 0;
  for (const item of claimed.rows) {
    try {
      await withTransaction(db, async (tx) => {
        const candidates = await extract(tx, item).catch((error: unknown) => {
          throw Object.assign(new Error(String(error instanceof Error ? error.message : error)), { reject: true });
        });
        const decisions: Decision[] = [];
        for (const c of candidates) decisions.push(await admit(tx, item, c));
        const written = decisions.filter((d) => d.memoryId && (d.outcome === "written" || d.outcome === "redacted" || d.outcome === "quarantined")).map((d) => d.memoryId!);
        const status = decisions.every((d) => d.outcome === "duplicate" || d.outcome === "near_duplicate") ? "duplicate"
          : decisions.some((d) => d.outcome === "quarantined") && !decisions.some((d) => d.outcome === "written" || d.outcome === "redacted") ? "quarantined"
          : written.length ? "promoted" : "rejected";
        await tx.query(
          `UPDATE memory_ingestion SET status = $2, lease_until = NULL, decision = $3, memory_ids = $4, processed_at = clock_timestamp() WHERE id = $1`,
          [item.id, status, JSON.stringify({ candidates: decisions }), written],
        );
      });
    } catch (error) {
      const reject = (error as { reject?: boolean }).reject || item.attempts >= 5;
      await db.query(
        `UPDATE memory_ingestion SET status = $2, lease_until = NULL, decision = $3, processed_at = CASE WHEN $2 = 'rejected' THEN clock_timestamp() END WHERE id = $1`,
        [item.id, reject ? "rejected" : "pending", JSON.stringify({ error: error instanceof Error ? error.message : String(error) })],
      );
    }
    settled++;
  }
  return settled;
}

/** API: a client (Claude Code, Codex, Hermes, a connector) submits a source item for governed ingestion. */
export async function submitIngestion(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>) {
  requirePermission(principal, "write");
  if (principal.agentId && principal.agentId !== agentId) throw forbidden();
  const sourceKind = text(body.sourceKind, "sourceKind", 40);
  if (!(INGEST_KINDS as readonly string[]).includes(sourceKind)) throw badRequest(`sourceKind must be one of ${INGEST_KINDS.join(", ")}`);
  const payload = object(body.payload);
  const sourceRef = text(body.sourceRef, "sourceRef", 300);
  const key = optionalText(body.idempotencyKey, "idempotencyKey", 200) ?? `${sourceKind}:${sourceRef}`;
  // Content arriving from outside the tenant (web pages, third-party repos) is external whatever the caller's role.
  const originTrust: Trust = body.external === true ? "external" : trustOfRole(principal.role, Boolean(principal.agentId));
  if (JSON.stringify(payload).length > 64_000) throw badRequest("payload is too large");
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    const r = await enqueueIngestion(tx, principal.tenantId, {
      agentId, sourceKind, sourceRef, originTrust, payload, dedupeKey: `api:${principal.principalId}:${key}`, submittedBy: principal.principalId,
    });
    return { ingestionId: r.id, created: r.created, originTrust };
  });
}

export async function ingestionStatus(db: Db, principal: Principal, agentId: string, limit = 50) {
  await getAgent(db, principal, agentId);
  const { rows } = await db.query(
    `SELECT id, source_kind, source_ref, origin_trust, status, attempts, decision, memory_ids, created_at, processed_at
       FROM memory_ingestion WHERE tenant_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT $3`,
    [principal.tenantId, agentId, Math.min(200, Math.max(1, limit))],
  );
  return rows;
}

export { ensureState };
