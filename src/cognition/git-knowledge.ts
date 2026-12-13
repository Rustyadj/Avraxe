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

function projectKey(value: unknown) {
  const key = text(value, "Project", 80);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) throw badRequest("Project must be a simple lower-case identifier");
  return key;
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
  const revision = text(body.revision, "Git revision", 64);
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(revision)) throw badRequest("Use a full Git commit SHA");
  const file = object(body.file);
  if (file.path !== "AGENTS.md") throw badRequest("Select the supported project projection path");
  if (typeof file.content !== "string" || !file.content || file.content.length > 58000) throw badRequest("Invalid project projection");
  const content = file.content;
  const digest = sha256(content);
  if (body.digest !== digest) throw badRequest("The projection digest does not match its content");
  if (scanSensitive(content).findings.length || scanInjection(content).length) throw conflict("The revision requires content review");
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

export async function knowledgeRevisions(db: Db, principal: Principal, agentId: string) {
  await getAgent(db, principal, agentId);
  return (await db.query(`SELECT project,revision,digest,paths,recorded_at FROM knowledge_revisions
    WHERE tenant_id=$1 AND agent_id=$2 ORDER BY recorded_at DESC LIMIT 100`, [principal.tenantId, agentId])).rows;
}
