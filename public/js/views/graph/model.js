/**
 * Graph data, derived from Sentinel's temporal model. The server serves the
 * same TypeScript module it type-checks (types stripped), so the console and
 * the API can never disagree about what holds at a point in time.
 */
import {
  LAYOUT_SIZE, chainOf, changeEvents, endOf, histogram, layoutTimeline, neighbourhood, snapshot, startOf,
} from "/lib/graph/timeline-model.ts";
import { CLUSTER_LABEL, TIME_WINDOWS, clusterColor, clusterOf, nodeRadius, recencyIntensity } from "/lib/graph/semantics.ts";

export {
  CLUSTER_LABEL, TIME_WINDOWS, chainOf, changeEvents, clusterColor, clusterOf, endOf, histogram, neighbourhood,
  recencyIntensity, snapshot, startOf,
};

const CX = LAYOUT_SIZE.width / 2;
const CY = LAYOUT_SIZE.height / 2;
/** Sentinel's stage is an ellipse; the physics keeps its proportions. */
export const ASPECT = (LAYOUT_SIZE.width / 2 - 70) / (LAYOUT_SIZE.height / 2 - 34);
/** Ring guides drawn behind the graph, as fractions of Sentinel's half-height. */
export const RING_GUIDES = [0.24, 0.5, 0.72, 0.88].map((f) => f * (LAYOUT_SIZE.height / 2 - 34));

/** How each structural relation behaves physically. `null` distance keeps the seeded geometry. */
const LINKS = {
  remembers: { distance: null, strength: 0.03 },
  hub: { distance: null, strength: 0.12 },
  project: { distance: 72, strength: 0.2 },
  shared: { distance: 72, strength: 0.2 },
  subject: { distance: 54, strength: 0.28 },
  object: { distance: 54, strength: 0.28 },
  dependency: { distance: 80, strength: 0.12 },
  contradiction: { distance: 96, strength: 0.06 },
  version: { distance: 22, strength: 0.6 },
  other: { distance: 70, strength: 0.15 },
};

/** An edge's structural kind, from the id prefix the knowledge timeline assigns. */
export function edgeKind(edge) {
  if (edge.type === "contradicts") return "contradiction";
  if (edge.type === "supersedes") return "version";
  const prefix = edge.id.slice(0, Math.max(0, edge.id.indexOf(":")));
  if (prefix === "knows") return "remembers";
  return prefix in LINKS ? prefix : "other";
}

/** Sentinel's node shapes: decisions are diamonds, tasks squares, containers hollow. */
export function shapeOf(node) {
  if (node.type === "Decision") return "diamond";
  if (node.type === "Task") return "square";
  if (node.type === "Project" || node.type === "Workspace") return "hollow";
  return "circle";
}

export const isHub = (node) => node.id.startsWith("project:") || node.id === "organization";
export const isMemory = (node) => !!node.memory;

/** Everything about a loaded graph that does not depend on the scrub position. */
export function prepare(graph) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const degree = new Map(graph.nodes.map((n) => [n.id, 0]));
  for (const e of graph.edges) {
    if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
    degree.set(e.from, degree.get(e.from) + 1);
    degree.set(e.to, degree.get(e.to) + 1);
  }
  const agentId = graph.agent?.id ?? graph.nodes.find((n) => n.type === "Agent")?.id ?? null;
  const clusters = [...new Set(graph.nodes.map((n) => clusterOf(n.type)))];
  return {
    graph, byId, degree, agentId, clusters,
    seeds: layoutTimeline(graph),
    hubs: graph.nodes.filter(isHub).sort((a, b) => (a.id === "organization") - (b.id === "organization") || a.title.localeCompare(b.title)),
    // Owner instructions are the decisions of an Avraxe agent's history.
    markers: graph.nodes.filter((n) => n.memory?.epistemic === "instruction"),
    memories: graph.nodes.filter(isMemory).length,
  };
}

/**
 * Physics bodies for a prepared graph. Positions carry over from `previous`
 * (a live reload) so nothing jumps; a new node starts beside a neighbour that
 * was already placed, so arrivals grow out of what they connect to.
 */
export function bodies(prepared, previous) {
  const { graph, byId, degree, seeds, agentId } = prepared;
  const index = new Map(graph.nodes.map((n, i) => [n.id, i]));
  const neighbours = new Map();
  for (const e of graph.edges) {
    if (!index.has(e.from) || !index.has(e.to)) continue;
    (neighbours.get(e.from) ?? neighbours.set(e.from, []).get(e.from)).push(e.to);
    (neighbours.get(e.to) ?? neighbours.set(e.to, []).get(e.to)).push(e.from);
  }
  const nodes = graph.nodes.map((n) => {
    const seed = seeds.get(n.id);
    const ax = seed.x - CX;
    const ay = seed.y - CY;
    const focal = n.id === agentId;
    const radius = nodeRadius(degree.get(n.id) ?? 0, focal);
    const held = previous?.get(n.id);
    const near = !held && previous ? (neighbours.get(n.id) ?? []).map((id) => previous.get(id)).find(Boolean) : null;
    const offset = hashUnit(n.id) * Math.PI * 2;
    return {
      id: n.id,
      x: held?.x ?? (near ? near.x + Math.cos(offset) * 14 : ax),
      y: held?.y ?? (near ? near.y + Math.sin(offset) * 14 : ay),
      vx: held?.vx ?? 0,
      vy: held?.vy ?? 0,
      fx: held ? held.fx : focal ? 0 : undefined,
      fy: held ? held.fy : focal ? 0 : undefined,
      radius,
      r: radius + 2,
      ring: focal ? null : Math.hypot(ax / ASPECT, ay),
      ax, ay,
      charge: -24 - Math.min(degree.get(n.id) ?? 0, 40) * 1.2,
    };
  });

  const links = [];
  const seen = new Set();
  const add = (from, to, kind) => {
    const s = index.get(from);
    const t = index.get(to);
    if (s === undefined || t === undefined || s === t) return;
    const key = s < t ? `${s}:${t}:${kind}` : `${t}:${s}:${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    const spec = LINKS[kind];
    const distance = spec.distance ?? Math.hypot(nodes[s].ax - nodes[t].ax, nodes[s].ay - nodes[t].ay);
    links.push({ source: s, target: t, distance: Math.max(distance, nodes[s].r + nodes[t].r + 4), strength: spec.strength });
  };
  for (const e of graph.edges) add(e.from, e.to, edgeKind(e));
  // Versions of one fact sit together: supersession, then lineage order.
  for (const n of graph.nodes) if (n.supersededById && byId.has(n.supersededById)) add(n.id, n.supersededById, "version");
  const lineages = new Map();
  for (const n of graph.nodes) if (n.lineageId) (lineages.get(n.lineageId) ?? lineages.set(n.lineageId, []).get(n.lineageId)).push(n);
  for (const members of lineages.values()) {
    members.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id));
    for (let i = 1; i < members.length; i += 1) add(members[i - 1].id, members[i].id, "version");
  }
  return { nodes, links, index };
}

const RELATION = { superseded: "Replaces", contradiction: "Contradicts" };
/** Event kinds in words. A supersession event points at the new version, so it reads "Updated". */
export const EVENT_LABEL = { added: "Added", superseded: "Updated", closed: "Ended", contradiction: "Conflict" };

/**
 * A change event in the console's words: the node's own title, plus the other
 * side of a supersession or contradiction. Sentinel's one-line `title` was
 * written for short labels; memory titles are whole sentences.
 */
export function describeEvent(event, byId) {
  const node = byId.get(event.nodeId);
  const related = event.relatedId ? byId.get(event.relatedId) : null;
  return {
    title: node?.title ?? event.title,
    relation: related && RELATION[event.kind] ? `${RELATION[event.kind]} “${related.title}”` : null,
  };
}

/** The scrubber's range for a time window on one clock, always ending now. */
export function rangeFor(graph, windowId, axis = "valid", now = Date.now()) {
  // The earliest moment anything holds on this clock; the recorded clock usually starts later.
  let start = Infinity;
  for (const node of graph.nodes ?? []) start = Math.min(start, startOf(node, axis));
  if (!Number.isFinite(start)) start = new Date(graph.from).getTime();
  const hours = TIME_WINDOWS.find((w) => w.id === windowId)?.hours ?? null;
  const from = hours ? Math.max(start, now - hours * 3_600_000) : start;
  return { from: Math.min(from, now - 3_600_000), to: now };
}

/** How a node stands at t, in words, for badges and announcements. */
export function statusOf(node, state) {
  if (state === "future") return { label: "Not yet known", tone: "" };
  if (state === "live") return { label: node.memory ? "Valid" : "Present", tone: "ok" };
  if (node.recordedTo) return { label: "Retracted", tone: "danger" };
  if (node.supersededById) return { label: "Superseded", tone: "info" };
  return { label: "Closed", tone: "" };
}

function hashUnit(value) {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) { h ^= value.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967296;
}
