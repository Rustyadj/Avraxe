import type { Queryable } from "../db/pool.ts";
import { getAgent } from "../agents/agents.ts";
import type { Principal } from "../identity/principals.ts";
import { LAYOUT_SIZE, layoutTimeline } from "../lib/graph/timeline-model.ts";
import { history, HISTORY_LIMIT, snapshot, type TimePoint } from "./memory.ts";

/**
 * Persisted history is authoritative. Sentinel's timeline layout positions the
 * nodes; the store's independent valid/recorded intervals decide visibility.
 */
export async function graphView(q: Queryable, principal: Principal, agentId: string, at: TimePoint) {
  const agent = await getAgent(q, principal, agentId);
  const rows = await history(q, principal, agentId);
  const live = new Set((await snapshot(q, principal, agentId, at)).map((m) => m.id));
  const known = at.knownAt?.getTime() ?? Number.POSITIVE_INFINITY;
  const visible = rows.filter((m) => m.recorded_from.getTime() <= known);
  const iso = (d: Date) => d.toISOString();
  const nodes = visible.map((m) => ({
    id: m.id,
    type: "Memory" as const,
    title: m.content,
    summary: m.source,
    scope: m.scope,
    projectId: null,
    workspaceId: null,
    version: 1,
    validFrom: iso(m.valid_from),
    validTo: m.valid_to ? iso(m.valid_to) : null,
    recordedAt: iso(m.recorded_from),
    supersededById: null,
    changeReason: m.reason,
    changedBy: m.recorded_by,
  }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = visible
    .filter((m) => m.predecessor_id && ids.has(m.predecessor_id))
    .map((m) => ({
      id: `${m.id}-prior`,
      from: m.predecessor_id!,
      to: m.id,
      type: "supersedes",
      validFrom: iso(m.valid_from),
      validTo: null,
      changeReason: m.reason,
    }));
  const times = visible.map((m) => m.recorded_from.getTime());
  const truncated = rows.length >= HISTORY_LIMIT;
  const positions = layoutTimeline({
    from: iso(new Date(Math.min(agent.created_at.getTime(), ...times))),
    to: iso(new Date(Math.max(Date.now(), ...times))),
    truncated,
    nodes,
    edges,
  });
  return {
    width: LAYOUT_SIZE.width,
    height: LAYOUT_SIZE.height,
    agent: { id: agent.id, name: agent.name },
    nodes: nodes.map((n) => ({ ...n, ...positions.get(n.id), live: live.has(n.id) })),
    edges,
    truncated,
  };
}

/** Resolve canonical entity keys only within the authorized fact projection. */
export async function knowledgeGraph(q: Queryable, principal: Principal, agentId: string, at: TimePoint, entity: string | null) {
  const rows = await snapshot(q, principal, agentId, at, { relationshipEntity: entity });
  const entities = new Map<string, { id: string; key: string; scope: string }>();
  const edges = [];
  for (const row of rows.slice(0, HISTORY_LIMIT)) {
    if (!row.relation_subject || !row.relation_predicate || !row.relation_object) continue;
    const entityId = (key: string) => {
      const id = `${row.scope}:${key}`;
      if (!entities.has(id)) entities.set(id, { id, key, scope: row.scope });
      return id;
    };
    edges.push({
      id: row.id, from: entityId(row.relation_subject), to: entityId(row.relation_object),
      predicate: row.relation_predicate, logicalId: row.logical_id, confidence: row.confidence,
      source: row.source, recordedBy: row.recorded_by, content: row.content,
      validFrom: row.valid_from, validTo: row.valid_to, recordedFrom: row.recorded_from, recordedTo: row.recorded_to,
    });
  }
  return { entities: [...entities.values()], edges, truncated: rows.length > HISTORY_LIMIT };
}
