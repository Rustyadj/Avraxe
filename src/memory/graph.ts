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
    scope: "agent",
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
