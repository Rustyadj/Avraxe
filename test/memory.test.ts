import { proseContradictions } from "../src/memory/contradictions.ts";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { testDatabase, tenant } from "./helpers.ts";
import type { Db } from "../src/db/pool.ts";
import { createAgent, getAgent, listAgents } from "../src/agents/agents.ts";
import { correct, history, listExperiences, observe, recordExperience, snapshot } from "../src/memory/memory.ts";
import { AppError } from "../src/errors.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop?.());

const at = (validAt: number | Date | null, knownAt: Date | null) => ({
  validAt: validAt === null ? null : new Date(validAt),
  knownAt,
});

test("bitemporal correction keeps both clocks independently queryable", async () => {
  const { principal } = await tenant(db);
  const a = await createAgent(db, principal, { name: "A", role: "Research" });
  const old = await observe(db, principal, a.id, { content: "Supplier rock is limestone", source: "owner", validFrom: 1000 });
  const next = await correct(db, principal, a.id, old.id, { content: "Supplier rock is basalt", source: "receipt", reason: "Correction", validFrom: 2000 });

  assert.equal((await snapshot(db, principal, a.id, at(3000, old.recorded_from)))[0]?.content, old.content, "as known before the correction");
  assert.equal((await snapshot(db, principal, a.id, at(1500, next.recorded_from)))[0]?.content, old.content, "prefix still valid");
  assert.equal((await snapshot(db, principal, a.id, at(3000, next.recorded_from)))[0]?.content, next.content);
  assert.ok(next.recorded_from > old.recorded_from);
  assert.equal(next.predecessor_id, old.id);
  assert.equal((await history(db, principal, a.id)).length, 3);
});

test("a superseded version cannot be corrected and corrections must fall inside validity", async () => {
  const { principal } = await tenant(db);
  const a = await createAgent(db, principal, { name: "A", role: "R" });
  const m = await observe(db, principal, a.id, { content: "x", source: "s", validFrom: 5000 });
  await assert.rejects(correct(db, principal, a.id, m.id, { content: "y", source: "s", reason: "r", validFrom: 4000 }), (e: unknown) => e instanceof AppError && e.status === 422);
  await correct(db, principal, a.id, m.id, { content: "y", source: "s", reason: "r" });
  await assert.rejects(correct(db, principal, a.id, m.id, { content: "z", source: "s", reason: "r" }), (e: unknown) => e instanceof AppError && e.status === 404);
});

test("concurrent corrections of one version: exactly one wins", async () => {
  const { principal } = await tenant(db);
  const a = await createAgent(db, principal, { name: "A", role: "R" });
  const m = await observe(db, principal, a.id, { content: "base", source: "s" });
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => correct(db, principal, a.id, m.id, { content: "v" + i, source: "s", reason: "race" })),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await snapshot(db, principal, a.id, at(null, null))).length, 1);
});

test("the database rejects overlapping current versions of one fact", async () => {
  const { principal } = await tenant(db);
  const a = await createAgent(db, principal, { name: "A", role: "R" });
  const m = await observe(db, principal, a.id, { content: "only", source: "s" });
  await assert.rejects(
    db.query(
      `INSERT INTO memory_versions (logical_id, tenant_id, agent_id, content, source, reason, valid_from, recorded_from)
       VALUES ($1, $2, $3, 'dup', 's', 'r', $4, clock_timestamp())`,
      [m.logical_id, principal.tenantId, a.id, m.valid_from],
    ),
    /exclusion constraint/,
  );
});

test("tenants are isolated: another tenant's agent is not found", async () => {
  const one = await tenant(db, "One");
  const two = await tenant(db, "Two");
  const a = await createAgent(db, one.principal, { name: "A", role: "R" });
  await observe(db, one.principal, a.id, { content: "secret", source: "s" });
  await assert.rejects(getAgent(db, two.principal, a.id), (e: unknown) => e instanceof AppError && e.status === 404);
  await assert.rejects(snapshot(db, two.principal, a.id, at(null, null)), (e: unknown) => e instanceof AppError && e.status === 404);
  await assert.rejects(observe(db, two.principal, a.id, { content: "x", source: "s" }));
  assert.equal((await listAgents(db, two.principal)).length, 0);
});

test("experiences are recorded per agent with attested evidence", async () => {
  const { principal } = await tenant(db);
  const a = await createAgent(db, principal, { name: "A", role: "R" });
  const b = await createAgent(db, principal, { name: "B", role: "R" });
  const e = await recordExperience(db, principal, a.id, { objective: "Verify quote", outcome: "Received", evidence: "Owner confirmed", success: true });
  assert.equal(e.success, true);
  assert.equal((await listExperiences(db, principal, b.id)).length, 0);
  await assert.rejects(recordExperience(db, principal, a.id, { objective: "o", outcome: "o", evidence: "e", success: "yes" }));
});

test("graph shows correction lineage at each knowledge instant without leaking other agents", async () => {
  const { graphView } = await import("../src/memory/graph.ts");
  const { principal } = await tenant(db);
  const a = await createAgent(db, principal, { name: "Lisa", role: "Research" });
  const b = await createAgent(db, principal, { name: "Other", role: "Research" });
  const original = await observe(db, principal, a.id, { content: "Original", source: "owner", validFrom: 1000 });
  await observe(db, principal, b.id, { content: "Private", source: "owner" });
  const next = await correct(db, principal, a.id, original.id, { content: "Corrected", source: "receipt", reason: "New evidence", validFrom: 2000 });
  const current = await graphView(db, principal, a.id, at(3000, next.recorded_from));
  assert.deepEqual(current.nodes.filter((n) => n.live).map((n) => n.id), [next.id]);
  assert.ok(current.edges.some((e) => e.from === original.id && e.to === next.id));
  assert.ok(current.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y) && n.title !== "Private"));
  const past = await graphView(db, principal, a.id, at(3000, original.recorded_from));
  assert.deepEqual(past.nodes.map((n) => n.id), [original.id]);
});

test("observation retries and concurrent identical facts consolidate; contradictions require correction", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "A", role: "R" });
  const observation = {
    content: "Orion queue is available", source: "status log", kind: "semantic", factKey: "queue.orion.state",
    validFrom: "2025-01-01T00:00:00Z", confidence: 0.8,
  };
  const items = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    observe(db, principal, agent.id, { ...observation, idempotencyKey: index < 4 ? "retry" : "independent-" + index }),
  ));
  assert.equal(new Set(items.map((item) => item.id)).size, 1);
  await assert.rejects(observe(db, principal, agent.id, { ...observation, source: "another", idempotencyKey: "retry" }),
    { code: "CONFLICT" });
  await assert.rejects(observe(db, principal, agent.id, { ...observation, content: "Orion queue is offline" }),
    { code: "MEMORY_CONTRADICTION" });
  const original = items[0]!;
  const updated = await correct(db, principal, agent.id, original.id, {
    content: "Orion queue is offline", source: "incident log", reason: "Verified outage",
    validFrom: "2025-03-01T00:00:00Z", confidence: 1,
  });
  assert.equal(updated.fact_key, observation.factKey);
  assert.equal(updated.confidence, 1);
  const retry = await observe(db, principal, agent.id, { ...observation, idempotencyKey: "retry" });
  assert.equal(retry.id, original.id, "the idempotency key always refers to the original mutation");
  const january = await snapshot(db, principal, agent.id, { validAt: new Date("2025-01-15"), knownAt: updated.recorded_from });
  assert.equal(january[0]?.content, original.content);
  assert.equal(january[0]?.confidence, 0.8);
});

test("expired working memory stays available at historical valid time but leaves live recall", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "A", role: "R" });
  const note = await observe(db, principal, agent.id, {
    content: "Temporary north gate code", kind: "working", source: "shift handoff", validFrom: "2025-01-01T00:00:00Z",
  });
  assert.equal(note.valid_to?.toISOString(), "2025-01-02T00:00:00.000Z");
  const current = await snapshot(db, principal, agent.id, { validAt: null, knownAt: null });
  assert.equal(current.length, 0);
  const historical = await snapshot(db, principal, agent.id, { validAt: new Date("2025-01-01T12:00:00Z"), knownAt: note.recorded_from });
  assert.equal(historical[0]?.id, note.id);
});

test("prose disputes normalize unit equivalence and detect disjoint limits", async () => {
  const { principal } = await tenant(db);
  const a = await createAgent(db, principal, { name: "A", role: "R" });
  await observe(db, principal, a.id, { content: "The cache timeout is at least 2 minutes.", source: "runbook" });
  const compare = (content: string) => proseContradictions(db, principal, a.id, content, { validAt: null, knownAt: null });
  assert.equal((await compare("The cache timeout is 120 seconds.")).candidates.length, 0);
  assert.equal((await compare("The cache timeout is at most 119.5 seconds.")).candidates[0]?.attribute, "duration");
  assert.equal((await compare("The cache timeout is at most 121 seconds.")).candidates.length, 0);
  assert.equal((await compare("The cache timeout is 100 bytes.")).candidates.length, 0);
});
