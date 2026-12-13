import type { Db } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { getAgent } from "../agents/agents.ts";
import { badRequest, conflict } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { object, text } from "../validate.ts";
import { agentsMarkdown } from "./knowledge.ts";
import { scanInjection, scanSensitive } from "./guards.ts";
import { sha256 } from "./text.ts";
import { enqueueIngestion } from "./events.ts";
import { isErased } from "./store.ts";

const incomingPath = ".avraxe/knowledge.md";

function projectKey(value: unknown) {
  const key = text(value, "Project", 80);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) throw badRequest("Project must be a simple lower-case identifier");
  return key;
}

function gitBlob(body: Record<string, unknown>, path: string, maximum: number) {
  const revision = text(body.revision, "Git revision", 64);
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(revision)) throw badRequest("Use a full Git commit SHA");
  const file = object(body.file);
  if (file.path !== path) throw badRequest("Select the supported project knowledge path");
  if (typeof file.content !== "string" || !file.content.trim() || Buffer.byteLength(file.content) > maximum) {
    throw badRequest("Invalid project knowledge content");
  }
  const content = file.content;
  const digest = sha256(content);
  if (body.digest !== digest) throw badRequest("The blob digest does not match its content");
  if (scanSensitive(content).findings.length || scanInjection(content).length) throw conflict("The revision requires content review");
  return { revision, content, digest };
}

/** Export reviewed knowledge; the workstation owner chooses where to publish the projection. */
export async function knowledgeProjection(db: Db, principal: Principal, agentId: string, value: unknown) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const project = projectKey(value);
  const markdown = await agentsMarkdown(db, principal, agentId, project);
  if (scanSensitive(markdown).findings.length) throw conflict("Review sensitive content before exporting project knowledge");
  return { format: "avraxe-git-projection-v1", project, file: "AGENTS.md", content: markdown, digest: sha256(markdown) };
}

export async function recordKnowledgeRevision(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const project = projectKey(body.project);
  const { revision, digest } = gitBlob(body, "AGENTS.md", 58000);
  // The local Git client independently reads the blob from the specified commit.
  // The server checks it against canonical data and retains the owner's receipt.
  const projection = await knowledgeProjection(db, principal, agentId, project);
  if (projection.digest !== digest) throw conflict("PostgreSQL knowledge changed. Export a fresh projection before recording the commit");
  return withTransaction(db, async (tx) => {
    const saved = await tx.query(`INSERT INTO knowledge_revisions (tenant_id,agent_id,project,revision,digest,paths)
      VALUES ($1,$2,$3,$4,$5,ARRAY['AGENTS.md']) ON CONFLICT DO NOTHING RETURNING project,revision,digest,paths,recorded_at`,
    [principal.tenantId, agentId, project, revision, digest]);
    if (saved.rows[0]) {
      await emit(tx, principal.tenantId, "knowledge.revision_recorded", agentId, { agentId, project, revision, digest, by: principal.principalId });
      return saved.rows[0];
    }
    const prior = (await tx.query(`SELECT project,revision,digest,paths,recorded_at FROM knowledge_revisions
      WHERE tenant_id=$1 AND agent_id=$2 AND project=$3 AND revision=$4`, [principal.tenantId, agentId, project, revision])).rows[0];
    if (prior?.digest !== digest) throw conflict("This revision already has a different projection");
    return prior;
  });
}

/** Ingest a reviewed Git blob as project evidence with a durable commit receipt. */
export async function importKnowledgeRevision(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const project = projectKey(body.project);
  const { revision, content, digest } = gitBlob(body, incomingPath, 4000);
  const sourceRef = `git:${project}:${revision}:${incomingPath}`;
  return withTransaction(db, async (tx) => {
    await getAgent(tx, principal, agentId);
    if (await isErased(tx, principal.tenantId, content)) throw conflict("This content has been erased");
    const receipt = await enqueueIngestion(tx, principal.tenantId, {
      agentId, sourceKind: "agent_observation", sourceRef, originTrust: "external",
      payload: { content, project, kind: "episodic", digest, revision, path: incomingPath },
      dedupeKey: `git-import:${agentId}:${sourceRef}`, submittedBy: principal.principalId,
    });
    const { rows } = await tx.query(
      `SELECT payload->>'digest' AS digest,status FROM memory_ingestion WHERE tenant_id=$1 AND agent_id=$2 AND id=$3`,
      [principal.tenantId, agentId, receipt.id],
    );
    if (rows[0]?.digest !== digest) throw conflict("This Git commit already has different content");
    if (receipt.created) await emit(tx, principal.tenantId, "knowledge.revision_imported", agentId,
      { agentId, project, revision, digest, ingestionId: receipt.id, by: principal.principalId });
    return { project, revision, digest, path: incomingPath, ingestionId: receipt.id, status: rows[0].status };
  });
}

export async function knowledgeImports(db: Db, principal: Principal, agentId: string) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  await getAgent(db, principal, agentId);
  return (await db.query(`SELECT id AS "ingestionId", payload->>'project' AS project, payload->>'revision' AS revision,
    payload->>'digest' AS digest, status, memory_ids AS "memoryIds" FROM memory_ingestion
    WHERE tenant_id=$1 AND agent_id=$2 AND dedupe_key LIKE 'git-import:%' ORDER BY created_at DESC,id LIMIT 100`,
  [principal.tenantId, agentId])).rows;
}

export async function knowledgeRevisions(db: Db, principal: Principal, agentId: string) {
  await getAgent(db, principal, agentId);
  return (await db.query(`SELECT project,revision,digest,paths,recorded_at FROM knowledge_revisions
    WHERE tenant_id=$1 AND agent_id=$2 ORDER BY recorded_at DESC LIMIT 100`, [principal.tenantId, agentId])).rows;
}
