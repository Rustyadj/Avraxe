import type { Queryable } from "../db/pool.ts";
import { getAgent } from "../agents/agents.ts";
import type { Principal } from "../identity/principals.ts";
import type { TimelineEdge, TimelineGraph, TimelineNode } from "../lib/graph/timeline-model.ts";
import type { KnowledgeObjectType } from "../lib/knowledge/types.ts";
import { HISTORY_LIMIT } from "./memory.ts";

/**
 * An agent's knowledge as Sentinel's TimelineGraph: every authorized memory
 * version with both clocks, plus the structure the data itself records
 * (relationship entities, projects, shared knowledge, provenance links and
 * contradictions). One response serves every point on the scrubber, so the
 * console never round-trips while scrubbing; visibility at a moment is
 * derived client-side by the same pure model the server type-checks.
 */

/** Graph titles are clipped; the Memory view holds full text. */
const TITLE_LIMIT = 1200;

export interface MemoryDetail {
  kind: string;
  epistemic: string;
  originTrust: string;
  derivation: string;
  confidence: number | null;
  importance: number | null;
  source: string;
  factKey: string | null;
  projectKey: string | null;
  relation: { subject: string; predicate: string; object: string } | null;
  strength: number | null;
  archived: boolean;
  quarantined: boolean;
  dispute: string;
  clipped: boolean;
}

export interface KnowledgeNode extends TimelineNode {
  /** Present on memory versions; structural nodes (agent, projects, entities) have none. */
  memory?: MemoryDetail;
}

export interface AgentKnowledgeGraph extends TimelineGraph {
  agent: { id: string; name: string };
  nodes: KnowledgeNode[];
}

interface Row {
  id: string;
  logical_id: string;
  content: string;
  clipped: boolean;
  source: string;
  reason: string;
  valid_from: Date;
  valid_to: Date | null;
  recorded_from: Date;
  recorded_to: Date | null;
  predecessor_id: string | null;
  recorded_by_name: string | null;
  kind: string;
  scope: "agent" | "organization";
  confidence: number | null;
  importance: number | null;
  fact_key: string | null;
  relation_subject: string | null;
  relation_predicate: string | null;
  relation_object: string | null;
  epistemic: string;
  origin_trust: string;
  derivation: string;
  project_key: string | null;
  strength: number | null;
  archived: boolean;
  quarantined: boolean;
  dispute: string;
}

/** An entity key's namespace names its kind ("person:ada"); anything else is a plain entity. */
const ENTITY_TYPES: Record<string, KnowledgeObjectType> = {
  person: "Person", people: "Person", user: "Person",
  org: "Organization", organization: "Organization", company: "Organization", team: "Organization",
  project: "Project", repo: "Repository", repository: "Repository", workspace: "Workspace",
  file: "File", doc: "File", document: "File", artifact: "Artifact",
  module: "Module", service: "Module", task: "Task", workflow: "Workflow",
  agent: "Agent", conversation: "Conversation", thread: "Conversation",
};

export function entityType(key: string): KnowledgeObjectType {
  const namespace = key.includes(":") ? key.slice(0, key.indexOf(":")) : "";
  return ENTITY_TYPES[namespace] ?? "Entity";
}

const iso = (d: Date) => d.toISOString();
const sameInstant = (a: Date | null, b: Date | null) => (a === null ? b === null : b !== null && a.getTime() === b.getTime());
const earlier = (a: string, b: string) => (a < b ? a : b);

/** A derived hub (project, entity, shared knowledge) holds from its first member on each clock. */
interface Hub { node: KnowledgeNode }
function hub(hubs: Map<string, Hub>, id: string, type: KnowledgeObjectType, title: string, scope: string, member: Row): KnowledgeNode {
  const validFrom = iso(member.valid_from);
  const recordedAt = iso(member.recorded_from);
  const held = hubs.get(id);
  if (held) {
    held.node.validFrom = earlier(held.node.validFrom, earlier(validFrom, recordedAt));
    held.node.recordedAt = earlier(held.node.recordedAt, recordedAt);
    return held.node;
  }
  const node: KnowledgeNode = {
    id, type, title, summary: null, scope, projectId: null, workspaceId: null, version: 1,
    validFrom: earlier(validFrom, recordedAt), validTo: null, recordedAt, supersededById: null,
    changeReason: null, changedBy: null,
  };
  hubs.set(id, { node });
  return node;
}

export async function agentKnowledgeTimeline(q: Queryable, principal: Principal, agentId: string): Promise<AgentKnowledgeGraph> {
  const agent = await getAgent(q, principal, agentId);
  const { rows } = await q.query<Row>(
    `SELECT m.id, m.logical_id, left(m.content, ${TITLE_LIMIT}) AS content, length(m.content) > ${TITLE_LIMIT} AS clipped,
            m.source, m.reason, m.valid_from, m.valid_to, m.recorded_from, m.recorded_to, m.predecessor_id,
            p.name AS recorded_by_name, m.kind, m.scope, m.confidence, m.importance, m.fact_key,
            m.relation_subject, m.relation_predicate, m.relation_object, m.epistemic, m.origin_trust, m.derivation, m.project_key,
            s.strength, s.archived_at IS NOT NULL AS archived, s.quarantined_at IS NOT NULL AS quarantined,
            coalesce(s.dispute_status, 'none') AS dispute
       FROM memory_versions m
       LEFT JOIN principals p ON p.id = m.recorded_by AND p.tenant_id = m.tenant_id
       LEFT JOIN memory_state s ON s.tenant_id = m.tenant_id AND s.logical_id = m.logical_id
      WHERE m.tenant_id = $1 AND (m.agent_id = $2 OR m.scope = 'organization') AND m.erased_at IS NULL
      ORDER BY m.recorded_from DESC, m.id LIMIT ${HISTORY_LIMIT}`,
    [principal.tenantId, agentId],
  );
  const ids = rows.map((r) => r.id);
  const [dependencies, contradictions] = ids.length === 0 ? [[], []] : await Promise.all([
    q.query<{ derived_id: string; source_id: string; relation: string; created_at: Date }>(
      `SELECT derived_id, source_id, relation, created_at FROM memory_dependencies
        WHERE tenant_id = $1 AND derived_id = ANY($2::uuid[]) AND source_id = ANY($2::uuid[])`,
      [principal.tenantId, ids],
    ).then((r) => r.rows),
    // Only this agent's own findings: another agent's review of shared knowledge stays its own.
    q.query<{ id: string; memory_a: string; memory_b: string; status: string; detected_at: Date; resolved_at: Date | null; detail: Record<string, unknown> }>(
      `SELECT id, memory_a, memory_b, status, detected_at, resolved_at, detail FROM memory_contradictions
        WHERE tenant_id = $1 AND agent_id = $2 AND memory_a = ANY($3::uuid[]) AND memory_b = ANY($3::uuid[])`,
      [principal.tenantId, agentId, ids],
    ).then((r) => r.rows),
  ]);

  // Supersession: a retracted version points at the version that replaced it;
  // a kept prefix points at the version that takes over when it ends.
  const children = new Map<string, Row[]>();
  const lineage = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.predecessor_id) children.set(row.predecessor_id, [...(children.get(row.predecessor_id) ?? []), row]);
    lineage.set(row.logical_id, [...(lineage.get(row.logical_id) ?? []), row]);
  }
  const successorOf = (row: Row): string | null => {
    if (row.recorded_to) {
      const next = children.get(row.id) ?? [];
      const main = next.find((c) => sameInstant(c.valid_to, row.valid_to)) ??
        [...next].sort((a, b) => b.valid_from.getTime() - a.valid_from.getTime())[0];
      return main?.id ?? null;
    }
    if (!row.valid_to) return null;
    const next = (lineage.get(row.logical_id) ?? []).find((o) => !o.recorded_to && sameInstant(o.valid_from, row.valid_to));
    return next?.id ?? null;
  };
  const versionOf = new Map<string, number>();
  for (const members of lineage.values()) {
    members
      .sort((a, b) => a.recorded_from.getTime() - b.recorded_from.getTime() || a.valid_from.getTime() - b.valid_from.getTime() || a.id.localeCompare(b.id))
      .forEach((row, i) => versionOf.set(row.id, i + 1));
  }

  const hubs = new Map<string, Hub>();
  const edges: TimelineEdge[] = [];
  const link = (id: string, from: string, to: string, type: string, row: Row) => edges.push({
    id, from, to, type, validFrom: earlier(iso(row.valid_from), iso(row.recorded_from)), validTo: null, changeReason: null,
  });
  const facts: KnowledgeNode[] = rows.map((row) => {
    const relation = row.relation_subject && row.relation_predicate && row.relation_object
      ? { subject: row.relation_subject, predicate: row.relation_predicate, object: row.relation_object }
      : null;
    if (relation) {
      const entity = (key: string) => hub(hubs, `entity:${row.scope}:${key}`, entityType(key), key, row.scope, row).id;
      link(`subject:${row.id}`, entity(relation.subject), row.id, "subject", row);
      link(`object:${row.id}`, row.id, entity(relation.object), relation.predicate, row);
    }
    if (row.project_key) {
      link(`project:${row.id}`, row.id, hub(hubs, `project:${row.project_key}`, "Project", row.project_key, row.scope, row).id, "belongs_to", row);
    } else if (row.scope === "organization") {
      link(`shared:${row.id}`, row.id, hub(hubs, "organization", "Organization", "Shared knowledge", "organization", row).id, "belongs_to", row);
    } else if (!relation) {
      link(`knows:${row.id}`, agent.id, row.id, "remembers", row);
    }
    return {
      id: row.id,
      type: "Memory",
      title: row.content,
      summary: null,
      scope: row.scope,
      projectId: row.project_key,
      workspaceId: null,
      version: versionOf.get(row.id) ?? 1,
      validFrom: iso(row.valid_from),
      validTo: row.valid_to ? iso(row.valid_to) : null,
      recordedAt: iso(row.recorded_from),
      recordedTo: row.recorded_to ? iso(row.recorded_to) : null,
      lineageId: row.logical_id,
      supersededById: successorOf(row),
      changeReason: row.reason,
      changedBy: row.recorded_by_name,
      memory: {
        kind: row.kind, epistemic: row.epistemic, originTrust: row.origin_trust, derivation: row.derivation,
        confidence: row.confidence, importance: row.importance, source: row.source, factKey: row.fact_key,
        projectKey: row.project_key, relation, strength: row.strength, archived: row.archived,
        quarantined: row.quarantined, dispute: row.dispute, clipped: row.clipped,
      },
    };
  });

  // Projects and shared knowledge hang off the agent that can see them.
  for (const { node } of hubs.values()) {
    if (node.id.startsWith("project:") || node.id === "organization") {
      edges.push({ id: `hub:${node.id}`, from: agent.id, to: node.id, type: "related_to", validFrom: node.validFrom, validTo: null, changeReason: null });
    }
  }
  for (const d of dependencies) {
    edges.push({
      id: `dependency:${d.derived_id}:${d.source_id}:${d.relation}`, from: d.derived_id, to: d.source_id, type: d.relation,
      validFrom: iso(d.created_at), validTo: null, changeReason: null,
    });
  }
  for (const c of contradictions) {
    const about = [c.detail.subject, c.detail.attribute].filter((v) => typeof v === "string" && v).join(" · ");
    const note = typeof c.detail.note === "string" && c.detail.note ? c.detail.note : null;
    edges.push({
      id: `contradiction:${c.id}`, from: c.memory_a, to: c.memory_b, type: "contradicts",
      validFrom: iso(c.detected_at), validTo: c.resolved_at ? iso(c.resolved_at) : null,
      changeReason: [about || null, c.status === "open" ? null : `${c.status}${note ? `: ${note}` : ""}`].filter(Boolean).join(" — ") || null,
    });
  }

  const nodes: KnowledgeNode[] = [...facts, ...[...hubs.values()].map((h) => h.node)];
  const created = iso(agent.created_at);
  const agentNode: KnowledgeNode = {
    id: agent.id, type: "Agent", title: agent.name, summary: agent.role, scope: "agent", projectId: null, workspaceId: null,
    version: 1, validFrom: nodes.reduce((min, n) => earlier(min, earlier(n.validFrom, n.recordedAt)), created),
    validTo: null, recordedAt: nodes.reduce((min, n) => earlier(min, n.recordedAt), created),
    supersededById: null, changeReason: null, changedBy: null,
  };
  return {
    agent: { id: agent.id, name: agent.name },
    from: agentNode.validFrom,
    to: iso(new Date()),
    truncated: rows.length >= HISTORY_LIMIT,
    nodes: [agentNode, ...nodes],
    edges,
  };
}
