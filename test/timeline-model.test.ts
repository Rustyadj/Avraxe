import assert from "node:assert/strict";
import test from "node:test";
import {
  chainOf, changeEvents, layoutTimeline, nodeState, snapshot,
  type TimelineGraph, type TimelineNode,
} from "../src/lib/graph/timeline-model.ts";

const iso = (s: string) => new Date(s).toISOString();
const at = (s: string) => new Date(s).getTime();

function node(id: string, over: Partial<TimelineNode>): TimelineNode {
  return {
    id, type: "Memory", title: id, summary: null, scope: "agent", projectId: null, workspaceId: null, version: 1,
    validFrom: iso("2024-01-01"), validTo: null, recordedAt: iso("2024-01-01"), supersededById: null,
    changeReason: null, changedBy: null, ...over,
  };
}
const graph = (nodes: TimelineNode[], edges: TimelineGraph["edges"] = []): TimelineGraph =>
  ({ from: iso("2019-01-01"), to: iso("2026-12-01"), truncated: false, nodes, edges });

test("Sentinel semantics are unchanged when the bitemporal extension is absent", () => {
  const v1 = node("v1", { title: "Plan A", validFrom: iso("2024-01-01"), validTo: iso("2024-03-01"), recordedAt: iso("2024-01-02"), supersededById: "v2" });
  const v2 = node("v2", { title: "Plan B", validFrom: iso("2024-03-01"), recordedAt: iso("2024-03-05"), changeReason: "Rescoped", version: 2 });
  const g = graph([v1, v2]);
  const lookup = (id: string) => g.nodes.find((n) => n.id === id);
  assert.equal(nodeState(v1, at("2024-02-01"), "valid"), "live");
  assert.equal(nodeState(v1, at("2024-03-02"), "valid"), "past");
  // On the recorded clock v1 holds until its successor was written down.
  assert.equal(nodeState(v1, at("2024-03-02"), "recorded", lookup), "live");
  assert.equal(nodeState(v1, at("2024-03-06"), "recorded", lookup), "past");
  for (const axis of ["valid", "recorded"] as const) {
    const kinds = changeEvents(g, axis).map((e) => `${e.kind}:${e.nodeId}`).sort();
    assert.deepEqual(kinds, ["added:v1", "superseded:v2"], axis);
  }
  assert.deepEqual(chainOf(g, "v2").map((n) => n.id), ["v1", "v2"]);
});

/**
 * Avraxe correction: "Office is in Leeds" (valid 2020→, recorded T0) is
 * corrected at T1 to "York" from 2024. The original row is retracted, Leeds is
 * kept as a prefix valid 2020→2024, and York succeeds it.
 */
function correction() {
  const T0 = "2025-01-10";
  const T1 = "2025-06-01";
  const original = node("A", { title: "Leeds", validFrom: iso("2020-01-01"), recordedAt: iso(T0), recordedTo: iso(T1), supersededById: "Y", lineageId: "L" });
  const prefix = node("P", { title: "Leeds", validFrom: iso("2020-01-01"), validTo: iso("2024-01-01"), recordedAt: iso(T1), supersededById: "Y", lineageId: "L" });
  const york = node("Y", { title: "York", validFrom: iso("2024-01-01"), recordedAt: iso(T1), changeReason: "Moved", lineageId: "L" });
  return { g: graph([original, prefix, york]), T0, T1 };
}

test("valid time reads as currently known: a retracted version is history, never current", () => {
  const { g } = correction();
  const states = (t: string) => Object.fromEntries(snapshot(g, at(t), { axis: "valid", history: true }).state);
  assert.deepEqual(states("2022-06-01"), { A: "past", P: "live", Y: "future" });
  assert.deepEqual(states("2025-09-01"), { A: "past", P: "past", Y: "live" });
  const current = snapshot(g, at("2025-09-01"), { axis: "valid", history: false });
  assert.deepEqual(current.visible.map((n) => n.id), ["Y"]);
  assert.equal(current.counts.live, 1);
});

test("recorded time replays what was believed: the original holds until it was retracted", () => {
  const { g, T1 } = correction();
  const states = (t: number) => Object.fromEntries(snapshot(g, t, { axis: "recorded", history: true }).state);
  assert.deepEqual(states(at("2025-03-01")), { A: "live", P: "future", Y: "future" });
  // The kept prefix describes the past, so it never holds as a belief about the present.
  assert.deepEqual(states(at(T1)), { A: "past", P: "past", Y: "live" });
});

test("each clock tells one story per correction, without restated versions", () => {
  const { g, T0, T1 } = correction();
  const story = (axis: "valid" | "recorded") =>
    changeEvents(g, axis).map((e) => [e.kind, e.nodeId, new Date(e.at).toISOString().slice(0, 10), e.detail]).reverse();
  assert.deepEqual(story("valid"), [
    ["added", "P", "2020-01-01", null],
    ["superseded", "Y", "2024-01-01", "Moved"],
  ]);
  assert.deepEqual(story("recorded"), [
    ["added", "A", T0, null],
    ["superseded", "Y", T1, "Moved"],
  ]);
});

test("a lineage is one seat and one version history, in the order it was written", () => {
  const { g } = correction();
  assert.deepEqual(chainOf(g, "Y").map((n) => n.id), ["A", "P", "Y"]);
  assert.deepEqual(chainOf(g, "P").map((n) => n.id), ["A", "P", "Y"]);
  // Projects sit on an inner ring, so three versions step outward without reaching the stage edge.
  const projects = g.nodes.map((n) => ({ ...n, type: "Project" as const }));
  const points = layoutTimeline({ ...g, nodes: [...projects, node("other", { type: "Project", lineageId: "M" })] });
  const angle = (id: string) => {
    const p = points.get(id)!;
    return Math.atan2(p.y - 340, (p.x - 500) / ((500 - 70) / (340 - 34)));
  };
  for (const p of points.values()) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
  assert.ok(Math.abs(angle("A") - angle("P")) < 1e-9 && Math.abs(angle("P") - angle("Y")) < 1e-9, "versions share their seat's angle");
  const radius = (id: string) => Math.hypot(points.get(id)!.x - 500, points.get(id)!.y - 340);
  assert.ok(radius("A") < radius("P") && radius("P") < radius("Y"), "later versions step outward");
});

test("contradictions hold only while open and mark both sides", () => {
  const a = node("a", { title: "Queue online" });
  const b = node("b", { title: "Queue offline" });
  const g = graph([a, b], [{ id: "c", from: "a", to: "b", type: "contradicts", validFrom: iso("2024-05-01"), validTo: iso("2024-06-01"), changeReason: null }]);
  const open = snapshot(g, at("2024-05-15"), { axis: "valid", history: false });
  assert.deepEqual([...open.contradicted].sort(), ["a", "b"]);
  assert.equal(open.counts.contradictions, 1);
  const resolved = snapshot(g, at("2024-07-01"), { axis: "valid", history: false });
  assert.equal(resolved.counts.contradictions, 0);
  assert.equal(resolved.links.length, 0);
});
