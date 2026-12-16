import type { KnowledgeObjectType } from "../knowledge/types.ts";
import { clusterOf, type SemanticCluster } from "./semantics.ts";

/**
 * The temporal knowledge graph, as the Graph timeline sees it.
 *
 * Pure functions only: the API hands over every row whose validity window
 * overlaps the range, and everything the screen shows at a point in time is
 * derived here. Client-safe (types and pure helpers, no server imports).
 */

export interface TimelineNode {
  id: string;
  type: KnowledgeObjectType;
  title: string;
  summary: string | null;
  scope: string;
  projectId: string | null;
  workspaceId: string | null;
  version: number;
  /** When the fact became true. */
  validFrom: string;
  /** When it stopped being true; null while it still is. */
  validTo: string | null;
  /** When Sentinel wrote it down (createdAt). */
  recordedAt: string;
  supersededById: string | null;
  changeReason: string | null;
  changedBy: string | null;
  /**
   * Bitemporal extension (Avraxe): when this version stopped being believed,
   * i.e. its recorded interval was closed by a correction or retraction.
   * Absent or null: still believed, and the Sentinel semantics apply unchanged.
   */
  recordedTo?: string | null;
  /**
   * Versions of one logical fact share a lineage (Avraxe `logical_id`). A
   * correction can split a fact into a kept prefix and a successor, so the
   * lineage, not a single supersession chain, groups its versions. Absent:
   * the supersession chain is the lineage.
   */
  lineageId?: string | null;
}

export interface TimelineEdge {
  id: string;
  from: string;
  to: string;
  type: string;
  validFrom: string;
  validTo: string | null;
  changeReason: string | null;
}

export interface TimelineGraph {
  from: string;
  to: string;
  truncated: boolean;
  nodes: TimelineNode[];
  edges: TimelineEdge[];
}

/** Which clock the scrubber runs on: when a fact was true, or when it was learned. */
export type TimeAxis = "valid" | "recorded";
export type NodeState = "future" | "live" | "past";

const ms = (iso: string) => new Date(iso).getTime();

export function startOf(node: TimelineNode, axis: TimeAxis): number {
  return ms(axis === "recorded" ? node.recordedAt : node.validFrom);
}

type Lookup = (id: string) => TimelineNode | undefined;

/**
 * When a fact stops holding on this axis. On the recorded axis a superseded
 * fact holds until its successor was written down, not until the successor's
 * valid start, so the view never shows a gap Sentinel did not know about.
 *
 * A retracted version (`recordedTo`) stops holding on the recorded axis when
 * it was retracted. The valid axis reads as currently known, so there a
 * retracted version describes no moment at all: it ends where it starts.
 */
export function endOf(node: TimelineNode, axis: TimeAxis, lookup?: Lookup): number | null {
  const retracted = node.recordedTo ? ms(node.recordedTo) : null;
  if (axis === "valid") {
    if (retracted !== null) return startOf(node, axis);
    return node.validTo ? ms(node.validTo) : null;
  }
  let end: number | null = null;
  if (node.validTo) {
    end = ms(node.validTo);
    const next = node.supersededById ? lookup?.(node.supersededById) : undefined;
    if (next) end = Math.max(end, ms(next.recordedAt));
  }
  if (retracted === null) return end;
  return end === null ? retracted : Math.min(end, retracted);
}

export function nodeState(node: TimelineNode, t: number, axis: TimeAxis, lookup?: Lookup): NodeState {
  if (t < startOf(node, axis)) return "future";
  const end = endOf(node, axis, lookup);
  if (end !== null && t >= end) return "past";
  return "live";
}

export interface SnapshotLink {
  id: string;
  from: string;
  to: string;
  type: string;
  /** Holds at t. Not-live links are history, drawn only when history is on. */
  live: boolean;
}

export interface Snapshot {
  state: Map<string, NodeState>;
  /** Nodes drawn at t: live ones, plus superseded/closed ones when history is on. */
  visible: TimelineNode[];
  links: SnapshotLink[];
  /** Node ids on either side of a contradiction that holds at t. */
  contradicted: Set<string>;
  counts: { live: number; past: number; links: number; contradictions: number };
}

export function snapshot(graph: TimelineGraph, t: number, opts: { axis: TimeAxis; history: boolean }): Snapshot {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const lookup = (id: string) => byId.get(id);
  const state = new Map<string, NodeState>();
  for (const node of graph.nodes) state.set(node.id, nodeState(node, t, opts.axis, lookup));
  const shown = (id: string) => {
    const s = state.get(id);
    return s === "live" || (s === "past" && opts.history);
  };

  const links: SnapshotLink[] = [];
  const contradicted = new Set<string>();
  let contradictions = 0;
  for (const edge of graph.edges) {
    if (!shown(edge.from) || !shown(edge.to) || t < ms(edge.validFrom)) continue;
    const live = (!edge.validTo || t < ms(edge.validTo)) && state.get(edge.from) === "live" && state.get(edge.to) === "live";
    if (!live && !opts.history) continue;
    if (live && edge.type === "contradicts") {
      contradicted.add(edge.from);
      contradicted.add(edge.to);
      contradictions += 1;
    }
    links.push({ id: edge.id, from: edge.from, to: edge.to, type: edge.type, live });
  }
  if (opts.history) {
    // Supersession is a column, not an edge: draw it so a replaced fact
    // visibly points at what replaced it.
    for (const node of graph.nodes) {
      if (node.supersededById && shown(node.id) && shown(node.supersededById)) {
        links.push({ id: `sup:${node.id}`, from: node.id, to: node.supersededById, type: "supersedes", live: false });
      }
    }
  }

  const visible = graph.nodes.filter((node) => shown(node.id));
  let live = 0;
  let past = 0;
  for (const s of state.values()) {
    if (s === "live") live += 1;
    else if (s === "past") past += 1;
  }
  return {
    state,
    visible,
    links,
    contradicted,
    counts: { live, past, links: links.filter((l) => l.live).length, contradictions },
  };
}

/** A node and everything one link away from it at this snapshot. */
export function neighbourhood(links: SnapshotLink[], id: string): Set<string> {
  const set = new Set([id]);
  for (const link of links) {
    if (link.from === id) set.add(link.to);
    if (link.to === id) set.add(link.from);
  }
  return set;
}

/**
 * The versions of the fact containing `id`, oldest first: its lineage when it
 * has one (ordered by when each version was written down), otherwise its
 * supersession chain.
 */
export function chainOf(graph: TimelineGraph, id: string): TimelineNode[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const lineage = byId.get(id)?.lineageId;
  if (lineage) {
    return graph.nodes
      .filter((n) => n.lineageId === lineage)
      .sort((a, b) => ms(a.recordedAt) - ms(b.recordedAt) || ms(a.validFrom) - ms(b.validFrom) || a.id.localeCompare(b.id));
  }
  const prior = new Map<string, string>();
  for (const n of graph.nodes) if (n.supersededById) prior.set(n.supersededById, n.id);
  let head = byId.get(id);
  if (!head) return [];
  const seen = new Set([head.id]);
  for (let p = prior.get(head.id); p && byId.has(p) && !seen.has(p); p = prior.get(p)) {
    head = byId.get(p)!;
    seen.add(p);
  }
  const chain = [head];
  for (let next = head.supersededById; next && byId.has(next) && !chain.some((c) => c.id === next); next = byId.get(next)!.supersededById) {
    chain.push(byId.get(next)!);
  }
  return chain;
}

// ---------------------------------------------------------------------------
// Layout: fixed over the whole window, so nothing jumps while scrubbing.
// ---------------------------------------------------------------------------

export const LAYOUT_SIZE = { width: 1000, height: 680 } as const;

/** Ring radius (fraction of the half-height) for each kind of thing. */
const RING_BY_CLUSTER: Record<SemanticCluster, number> = {
  agent: 0.24,
  project: 0.5,
  workspace: 0.5,
  conversation: 0.72,
  tool: 0.72,
  knowledge: 0.88,
  memory: 0.88,
  source: 0.88,
  external: 0.88,
};

function hash(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

export interface Point { x: number; y: number }

/**
 * Agents at the centre, projects around them, the work and what is known on
 * the outer rings. A supersession chain shares its root's seat, stepped
 * outward per version, so v2 sits beside v1.
 */
export function layoutTimeline(graph: TimelineGraph): Map<string, Point> {
  const { width, height } = LAYOUT_SIZE;
  const cx = width / 2;
  const cy = height / 2;
  const half = height / 2 - 34;
  const aspect = (width / 2 - 70) / half;

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const prior = new Map<string, string>();
  for (const n of graph.nodes) if (n.supersededById) prior.set(n.supersededById, n.id);
  // Versions order by validity, then by when they were written down.
  const versionOrder = (a: TimelineNode, b: TimelineNode) =>
    ms(a.validFrom) - ms(b.validFrom) || ms(a.recordedAt) - ms(b.recordedAt) || a.id.localeCompare(b.id);
  // A lineage's seat belongs to its earliest version.
  const lineageRoot = new Map<string, TimelineNode>();
  for (const n of graph.nodes) {
    if (!n.lineageId) continue;
    const held = lineageRoot.get(n.lineageId);
    if (!held || versionOrder(n, held) < 0) lineageRoot.set(n.lineageId, n);
  }
  const rootOf = (id: string) => {
    const lineage = byId.get(id)?.lineageId;
    if (lineage) return lineageRoot.get(lineage)!.id;
    let root = id;
    const seen = new Set([id]);
    for (let p = prior.get(root); p && !seen.has(p); p = prior.get(p)) {
      seen.add(p);
      root = p;
    }
    return root;
  };

  const seats = new Map<SemanticCluster, string[]>();
  const versionIndex = new Map<string, number>();
  const byRoot = new Map<string, string[]>();
  for (const node of graph.nodes) {
    const root = rootOf(node.id);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root)!.push(node.id);
  }
  for (const [root, members] of byRoot) {
    members.sort((a, b) => versionOrder(byId.get(a)!, byId.get(b)!));
    members.forEach((id, i) => versionIndex.set(id, i));
    const cluster = clusterOf(byId.get(root)!.type);
    if (!seats.has(cluster)) seats.set(cluster, []);
    seats.get(cluster)!.push(root);
  }

  const seatAngle = new Map<string, { angle: number; ring: number }>();
  for (const [cluster, roots] of seats) {
    roots.sort((a, b) => hash(a) - hash(b) || a.localeCompare(b));
    const offset = hash(cluster) * Math.PI * 2;
    const ring = RING_BY_CLUSTER[cluster];
    roots.forEach((root, i) => {
      // Crowded rings stagger across three tracks so labels have room.
      const track = roots.length > 18 ? (i % 3) - 1 : 0;
      seatAngle.set(root, { angle: offset + (i / roots.length) * Math.PI * 2, ring: ring + track * 0.06 });
    });
  }

  // Versions step outward until the edge of the stage, then step sideways,
  // so every version of a long chain keeps its own seat.
  const RADIAL_STEP = 0.07;
  const OUTER = 0.97;
  const ANGULAR_STEP = 0.075;
  const points = new Map<string, Point>();
  for (const node of graph.nodes) {
    const seat = seatAngle.get(rootOf(node.id))!;
    const k = versionIndex.get(node.id) ?? 0;
    const fit = Math.max(0, Math.floor((OUTER - seat.ring) / RADIAL_STEP + 1e-9));
    const radial = Math.min(k, fit);
    const sideways = k - radial;
    const r = Math.min(OUTER, seat.ring + radial * RADIAL_STEP) * half;
    const angle = seat.angle + sideways * ANGULAR_STEP;
    points.set(node.id, { x: cx + Math.cos(angle) * r * aspect, y: cy + Math.sin(angle) * r });
  }
  return points;
}

// ---------------------------------------------------------------------------
// What changed: events and their weekly density.
// ---------------------------------------------------------------------------

export type ChangeKind = "added" | "superseded" | "closed" | "contradiction";

export interface ChangeEvent {
  at: number;
  kind: ChangeKind;
  /** The node to select when the event is opened. */
  nodeId: string;
  title: string;
  detail: string | null;
  /** The other node of a supersession or contradiction, for clients that render it themselves. */
  relatedId?: string;
}

export function changeEvents(graph: TimelineGraph, axis: TimeAxis): ChangeEvent[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  // Read as currently known, a retracted version tells no story on the valid clock.
  const told = graph.nodes.filter((n) => !(axis === "valid" && n.recordedTo));
  const successors = new Set(told.map((n) => n.supersededById).filter((id): id is string => !!id));
  // A later version of a lineage restates the fact rather than adding one.
  const firstOfLineage = new Map<string, number>();
  for (const node of told) {
    if (!node.lineageId) continue;
    const start = startOf(node, axis);
    firstOfLineage.set(node.lineageId, Math.min(firstOfLineage.get(node.lineageId) ?? start, start));
  }
  const events: ChangeEvent[] = [];
  for (const node of told) {
    const start = startOf(node, axis);
    const restated = !!node.lineageId && firstOfLineage.get(node.lineageId)! < start;
    // A successor's arrival is the predecessor's supersession; one event, not two.
    if (!successors.has(node.id) && !restated) {
      events.push({ at: start, kind: "added", nodeId: node.id, title: `${node.title} added`, detail: null });
    }
    const end = endOf(node, axis, (id) => byId.get(id));
    // A version that never held on this clock never stopped holding on it.
    if (end !== null && end > start) {
      const next = node.supersededById ? byId.get(node.supersededById) : undefined;
      events.push(next
        ? { at: end, kind: "superseded", nodeId: next.id, relatedId: node.id, title: `${next.title} supersedes ${node.title}`, detail: next.changeReason }
        : { at: end, kind: "closed", nodeId: node.id, title: `${node.title} closed`, detail: node.changeReason });
    }
  }
  for (const edge of graph.edges) {
    if (edge.type !== "contradicts") continue;
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b) continue;
    events.push({ at: ms(edge.validFrom), kind: "contradiction", nodeId: a.id, relatedId: b.id, title: `${a.title} contradicts ${b.title}`, detail: edge.changeReason });
  }
  return events.sort((x, y) => y.at - x.at);
}

export function histogram(events: ChangeEvent[], from: number, to: number, buckets: number): number[] {
  const counts = new Array<number>(buckets).fill(0);
  const span = Math.max(1, to - from);
  for (const event of events) {
    if (event.at < from || event.at > to) continue;
    const bucket = Math.min(buckets - 1, Math.floor(((event.at - from) / span) * buckets));
    counts[bucket] = (counts[bucket] ?? 0) + 1;
  }
  return counts;
}
