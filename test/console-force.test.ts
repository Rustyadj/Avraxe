import assert from "node:assert/strict";
import test from "node:test";
import { createSimulation } from "../public/js/views/graph/force.js";

interface Body { id: string; x: number; y: number; vx: number; vy: number; r: number; ring: number | null; ax: number; ay: number; charge: number; fx?: number; fy?: number }

/** A hub-and-spoke graph seeded on rings, the shape the console feeds the simulation. */
function fixture(count: number) {
  const nodes: Body[] = [{ id: "agent", x: 0, y: 0, vx: 0, vy: 0, r: 14, ring: null, ax: 0, ay: 0, charge: -60, fx: 0, fy: 0 }];
  const links: { source: number; target: number; distance: number; strength: number }[] = [];
  for (let i = 1; i < count; i += 1) {
    const ring = i % 5 === 0 ? 150 : 270;
    const angle = (i / count) * Math.PI * 2;
    const x = Math.cos(angle) * ring;
    const y = Math.sin(angle) * ring;
    nodes.push({ id: `n${i}`, x, y, vx: 0, vy: 0, r: 6, ring, ax: x, ay: y, charge: -30 });
    links.push({ source: i % 5 === 0 ? 0 : i - (i % 5), target: i, distance: 60, strength: 0.2 });
  }
  return { nodes, links };
}

function settle(count: number) {
  const { nodes, links } = fixture(count);
  const sim = createSimulation({ aspect: 1 });
  sim.setGraph(nodes, links);
  const ticks = sim.run(1000);
  return { nodes, ticks, sim };
}

test("the force layout is deterministic, finite and cools", () => {
  const a = settle(300);
  const b = settle(300);
  assert.equal(a.sim.hot, false);
  assert.ok(a.ticks > 0 && a.ticks <= 300, `cooled in ${a.ticks} ticks`);
  for (const [i, n] of a.nodes.entries()) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), `${n.id} is finite`);
    assert.equal(n.x, b.nodes[i]!.x);
    assert.equal(n.y, b.nodes[i]!.y);
  }
});

test("pinned nodes stay put and rings keep their order", () => {
  const { nodes } = settle(200);
  const agent = nodes[0]!;
  assert.equal(agent.x, 0);
  assert.equal(agent.y, 0);
  const mean = (ring: number) => {
    const members = nodes.filter((n) => n.ring === ring);
    return members.reduce((sum, n) => sum + Math.hypot(n.x, n.y), 0) / members.length;
  };
  assert.ok(mean(150) < mean(270), "inner ring stays inside the outer ring");
});

test("coincident nodes are separated instead of producing NaN", () => {
  const nodes: Body[] = Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, x: 10, y: 10, vx: 0, vy: 0, r: 6, ring: 100, ax: 10, ay: 10, charge: -30 }));
  const sim = createSimulation();
  sim.setGraph(nodes, []);
  sim.run(400);
  for (const n of nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
  const spread = Math.max(...nodes.map((n) => n.x)) - Math.min(...nodes.map((n) => n.x));
  assert.ok(spread > 6, `nodes spread ${spread.toFixed(1)}px apart`);
});
