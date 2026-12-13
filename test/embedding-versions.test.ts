import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { testDatabase, tenant } from "./helpers.ts";
import type { Db } from "../src/db/pool.ts";
import { createAgent } from "../src/agents/agents.ts";
import { correct, observe } from "../src/memory/memory.ts";
import { backfillEmbeddings, recall } from "../src/memory/retrieval.ts";
import type { Embedder } from "../src/memory/embeddings.ts";
import {
  ModelSwitchingEmbedder, activateEmbeddingModel, embeddingCoverage, embeddingStorage, reembedBatch, rollbackEmbeddingModel,
} from "../src/memory/embedding-versions.ts";
import { eraseMemory } from "../src/cognition/forgetting.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop?.());

// Two deterministic concept models with different dimensions and axis orders, so a vector of
// one model compared with the other would be meaningless (and of the wrong size).
const CONCEPTS: Record<string, number> = { car: 0, automobile: 0, vehicle: 0, fruit: 1, apple: 1, invoice: 2, bill: 2 };
const conceptModel = (model: string, dims: number, axis: (i: number) => number): Embedder & { calls: number } => ({
  model, calls: 0,
  async embed(texts) {
    this.calls += texts.length;
    return texts.map((t) => {
      const v = new Array(dims).fill(0.01);
      for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) if (w in CONCEPTS) v[axis(CONCEPTS[w]!)] += 1;
      return v;
    });
  },
});
const now = { validAt: null, knownAt: null };

// Everything about a version except its active vector, which activation is allowed to swap.
const snapshotRows = async () => (await db.query(
  `SELECT id, to_jsonb(v) - 'embedding' - 'embedding_model' AS row FROM memory_versions v ORDER BY id`)).rows;
const vectorsOf = async (model: string) => (await db.query<{ id: string; v: string }>(
  `SELECT id, embedding::text AS v FROM memory_versions WHERE embedding_model = $1
   UNION ALL SELECT version_id, embedding::text FROM memory_embeddings WHERE model = $1 ORDER BY 1`, [model])).rows;

test("versioned embedding migration: resumable backfill, guarded activation, integrity, isolation and rollback", async () => {
  const old = conceptModel("old-v1", 4, (i) => i);
  const next = conceptModel("new-v2", 6, (i) => 5 - i);
  const switching = new ModelSwitchingEmbedder(old, [next]);
  assert.equal(await switching.refresh(db), "old-v1", "no activation recorded: the primary model is active");

  const { principal } = await tenant(db, "Migrating");
  const other = await tenant(db, "Neighbour");
  const agent = await createAgent(db, principal, { name: "Archivist", role: "R" });
  const neighbour = await createAgent(db, other.principal, { name: "N", role: "R" });
  const parked = await observe(db, principal, agent.id, { content: "The car is parked in bay four", source: "owner" });
  await observe(db, principal, agent.id, { content: "The fruit order arrives Tuesday", source: "owner" });
  await correct(db, principal, agent.id, parked.id, { content: "The car is parked in bay seven", source: "owner", reason: "moved" });
  await observe(db, other.principal, neighbour.id, { content: "Our automobile fleet invoice is overdue", source: "owner" });
  while (await backfillEmbeddings(db, switching) > 0);
  const before = await snapshotRows();
  const oldVectors = await vectorsOf("old-v1");
  assert.ok(oldVectors.length >= 4);

  // Resumable: a failure mid-way keeps what was stored and continues without re-embedding it.
  assert.equal(await reembedBatch(db, next, 1), 1);
  const failing: Embedder = { model: "new-v2", embed: async () => { throw new Error("provider down"); } };
  await assert.rejects(reembedBatch(db, failing, 2), /provider down/);
  const callsBefore = next.calls;
  let staged = 1;
  for (let n; (n = await reembedBatch(db, next, 2)) > 0;) staged += n;
  assert.equal(staged, oldVectors.length);
  assert.equal(next.calls - callsBefore, oldVectors.length - 1, "the already staged version was not embedded again");
  assert.equal(await reembedBatch(db, next), 0);

  // Activation is refused while any live memory lacks a target vector.
  const late = await observe(db, principal, agent.id, { content: "The invoice for the vehicle lease", source: "owner" });
  while (await backfillEmbeddings(db, switching) > 0);
  await assert.rejects(activateEmbeddingModel(db, "new-v2", "test"), /1 of \d+ live memories have no new-v2 vector/);
  assert.equal(await reembedBatch(db, next), 1);
  const coverage = await embeddingCoverage(db, "new-v2");
  assert.deepEqual([coverage.remaining, coverage.dimensions], [0, [6]]);

  const activation = await activateEmbeddingModel(db, "new-v2", "test");
  assert.equal(activation.previousModel, "old-v1");
  assert.equal(activation.versions, coverage.live);
  assert.equal(activation.archived, coverage.live);
  assert.equal(await switching.refresh(db), "new-v2");

  // Content, temporal clocks, provenance, logical identity and tenant are unchanged; only the active vector moved.
  const preserved = (await snapshotRows()).filter((r) => before.some((b) => b.id === r.id));
  assert.deepEqual(preserved, before);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM memory_versions WHERE embedding IS NOT NULL AND embedding_model <> 'new-v2'")).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM memory_embeddings WHERE model = 'new-v2'")).rows[0].n, 0);
  const storage = await embeddingStorage(db);
  assert.deepEqual(storage.map((s) => [s.model, s.place]), [["new-v2", "active"], ["old-v1", "staged"]]);
  assert.ok(storage[0]!.bytes > storage[1]!.bytes, "6-d vectors take more space than 4-d");

  // Retrieval uses the active model end to end, still finds paraphrases, and stays tenant-scoped.
  const found = await recall(db, principal, agent.id, "where is the automobile", now, { embedder: switching });
  assert.equal(found.mode, "hybrid");
  assert.match(found.results[0]!.memory.content, /car is parked in bay/);
  assert.ok(found.results.every((r) => r.memory.agent_id === agent.id));
  const theirs = await recall(db, other.principal, neighbour.id, "car bill", now, { embedder: switching });
  assert.ok(theirs.results.every((r) => r.memory.agent_id === neighbour.id));

  // A process still on the old model never compares its 4-d query with the 6-d active vectors.
  const stale = await recall(db, principal, agent.id, "where is the automobile", now, { embedder: old });
  assert.equal(stale.vectorUnavailable, "no embedded memory within distance");
  assert.equal(stale.mode, "lexical", "no old-model vectors are active, so no semantic candidates");

  // A memory written after activation is embedded with the new model, and the old model is kept complete for rollback.
  const after = await observe(db, principal, agent.id, { content: "An apple crate for the depot", source: "owner" });
  while (await backfillEmbeddings(db, switching) > 0);
  for (const e of switching.inactive) while (await reembedBatch(db, e) > 0);
  assert.equal((await embeddingCoverage(db, "old-v1")).remaining, 0);

  // Erasure removes the staged rollback vector too.
  const erased = await eraseMemory(db, principal, agent.id, after.id, { reason: "test erasure" });
  assert.equal((erased as { invalidated: { stagedEmbeddings: number } }).invalidated.stagedEmbeddings, 1);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM memory_embeddings WHERE version_id = $1", [after.id])).rows[0].n, 0);

  // Rollback restores the original vectors exactly, without re-embedding.
  const callsAtRollback = old.calls;
  const rolledBack = await rollbackEmbeddingModel(db, "test");
  assert.deepEqual([rolledBack.model, rolledBack.previousModel], ["old-v1", "new-v2"]);
  assert.equal(await switching.refresh(db), "old-v1");
  assert.equal(old.calls, callsAtRollback);
  const restored = new Map((await vectorsOf("old-v1")).map((r) => [r.id, r.v]));
  for (const { id, v } of oldVectors) assert.equal(restored.get(id), v);
  assert.ok(restored.has(late.id));
  const again = await recall(db, principal, agent.id, "where is the automobile", now, { embedder: switching });
  assert.match(again.results[0]!.memory.content, /car is parked in bay/);
  const reasons = (await db.query("SELECT model, reason FROM embedding_activations ORDER BY id")).rows;
  assert.deepEqual(reasons, [{ model: "new-v2", reason: "activate" }, { model: "old-v1", reason: "rollback" }]);
});

test("an activation naming a model this process does not have keeps the configured primary", async () => {
  const a = conceptModel("primary-x", 4, (i) => i);
  const b = conceptModel("next-y", 4, (i) => 3 - i);
  await db.query(`INSERT INTO embedding_activations (model, previous_model, dimensions, versions, archived, actor, reason)
    VALUES ('elsewhere-z', NULL, 4, 0, 0, 'test', 'activate')`);
  const switching = new ModelSwitchingEmbedder(a, [b]);
  assert.equal(await switching.refresh(db), "primary-x");
  assert.equal(switching.unconfiguredActiveModel, "elsewhere-z");
  assert.throws(() => new ModelSwitchingEmbedder(a, [conceptModel("primary-x", 4, (i) => i)]), /distinct/);
});
