import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMigrations, migrate, schemaIsCurrent } from "../src/db/migrate.ts";
import { createAgent, getAgent } from "../src/agents/agents.ts";
import { createObjective } from "../src/intelligence/objectives.ts";
import { recall } from "../src/memory/retrieval.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { enqueueOperation, operationDetails, operationSchedules, runOperation, scheduleOperation } from "../src/operations/kernel.ts";
import { withTransaction } from "../src/db/pool.ts";
import { claimNext, getTask } from "../src/execution/tasks.ts";
import { authenticate, bootstrapTenant } from "../src/identity/principals.ts";
import { experienceCalibration, observe, snapshot } from "../src/memory/memory.ts";
import { testDatabase } from "./helpers.ts";
import { backfillEventTimes } from "../src/cognition/event-times.ts";
import type { Db } from "../src/db/pool.ts";
import type { Principal } from "../src/identity/principals.ts";

/**
 * Pre-upgrade state is written as the earlier release wrote it. Current code
 * reads tables from later migrations, and production never runs it before
 * migrating (readiness requires a current schema).
 */
async function legacyMemory(db: Db, principal: Principal, agentId: string, content: string, source: string) {
  const id = crypto.randomUUID();
  await db.query(`INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason, valid_from, recorded_from, recorded_by)
    VALUES ($1, $1, $2, $3, $4, $5, 'Observation', date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', clock_timestamp()), $6)`,
    [id, principal.tenantId, agentId, content, source, principal.principalId]);
  return { id, content, source };
}

async function legacyVerified(db: Db, taskId: string, memoryId: string) {
  await db.query("UPDATE tasks SET status = 'running', operation_stage = 'EXECUTING', lease_owner = 'legacy', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 hour' WHERE id = $1", [taskId]);
  const evidence = (await db.query<{ id: string }>(
    "INSERT INTO operation_evidence(task_id, approach, verifier, facts) VALUES ($1, 'exact-snapshot', 'authoritative-version-read', $2) RETURNING id",
    [taskId, JSON.stringify({ versionId: memoryId })])).rows[0]!;
  await db.query(`UPDATE tasks SET status = 'succeeded', operation_stage = 'VERIFIED_COMPLETE', verified_evidence_id = $2,
    output = '{}', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL WHERE id = $1`, [taskId, evidence.id]);
}


test("additive migrations preserve the original tenant, memory, outcome and running execution", async () => {
  const { db, drop } = await testDatabase({ applyMigrations: false });
  try {
    const [initial, ...upgrades] = await loadMigrations();
    assert.equal(initial?.version, "001_kernel");
    await withTransaction(db, async (tx) => {
      await tx.query(`CREATE TABLE schema_migrations (
        version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
      await tx.query(initial!.sql);
      await tx.query("INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)", [initial!.version, initial!.checksum]);
    });
    const { tenantId, principalId, token } = await bootstrapTenant(db, { tenantName: "Existing", ownerName: "Owner" });
    const agent = (await db.query<{ id: string }>(`INSERT INTO agents (tenant_id, name, role, personality)
      VALUES ($1, 'Old agent', 'Researcher', 'Evidence orientated') RETURNING id`, [tenantId])).rows[0]!.id;
    const memoryId = crypto.randomUUID();
    await db.query(`INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason,
      valid_from, recorded_from, recorded_by) VALUES ($1, $1, $2, $3, 'Legacy fact', 'registry', 'Observation',
      clock_timestamp(), clock_timestamp(), $4)`, [memoryId, tenantId, agent, principalId]);
    await db.query(`INSERT INTO experiences (tenant_id, agent_id, objective, outcome, success, evidence, recorded_by)
      VALUES ($1, $2, 'Review', 'Passed', true, 'Fixture evidence', $3)`, [tenantId, agent, principalId]);
    const taskId = (await db.query<{ id: string }>(`INSERT INTO tasks (tenant_id, agent_id, kind, input, idempotency_key,
      status, at_most_once, attempts, lease_owner, lease_expires_at, runtime, requested_model, requested_by)
      VALUES ($1, $2, 'chat', '{"message":"Legacy work"}', 'old-key', 'running', false, 1, 'legacy-worker',
      clock_timestamp() + interval '1 hour', 'openai-compatible', 'fixture-model', $3) RETURNING id`, [tenantId, agent, principalId])).rows[0]!.id;

    const applied = await Promise.all([migrate(db), migrate(db)]);
    assert.deepEqual(applied.flat(), upgrades.map(({ version }) => version));
    assert.equal(await schemaIsCurrent(db), true);
    const owner = await authenticate(db, "Bearer " + token);
    const [memory] = await snapshot(db, owner, agent, { validAt: null, knownAt: null });
    assert.equal(memory?.id, memoryId);
    assert.equal(memory?.content, "Legacy fact");
    assert.equal(memory?.scope, "agent");
    assert.equal(memory?.kind, "semantic");
    assert.equal((await experienceCalibration(db, owner, agent)).sampleSize, 0);
    const task = await getTask(db, owner, taskId);
    assert.equal(task.status, "running");
    assert.equal(task.lease_owner, "legacy-worker");
  } finally {
    await drop();
  }
});

test("Phase 4 upgrades a populated Phase 3 database and preserves verified operation evidence", async () => {
  const { db, drop } = await testDatabase({ applyMigrations: false });
  try {
    const migrations = await loadMigrations();
    const lastV3 = migrations.findIndex(({ version }) => version === "008_operator_execution");
    await withTransaction(db, async (tx) => {
      await tx.query(`CREATE TABLE schema_migrations (
        version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
      for (const migration of migrations.slice(0, lastV3 + 1)) {
        await tx.query(migration.sql);
        await tx.query("INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
      }
    });
    const { token } = await bootstrapTenant(db, { tenantName: "Phase 3 tenant", ownerName: "Owner" });
    const principal = await authenticate(db, "Bearer " + token);
    const agent = await createAgent(db, principal, { name: "Existing operator", role: "Operator" });
    const memory = await legacyMemory(db, principal, agent.id, "Blue wing release certificate", "fixture");
    const registry = createCapabilityRegistry();
    const request = { capability: "memory.verify", objective: "Verify imported certificate", mode: "take_the_wheel",
      parameters: { content: memory.content } };
    const { task } = await enqueueOperation(db, registry, principal, agent.id, request);
    // Phase 3 does not have the full-text projection. The exact snapshot strategy
    // is the historical path available while exercising the prior schema.
    await db.query("UPDATE tasks SET status = 'running', operation_stage = 'EXECUTING', lease_owner = 'v3', lease_token = gen_random_uuid(), lease_expires_at = now() + interval '1 hour' WHERE id = $1", [task.id]);
    const evidence = (await db.query<{ id: string }>(
      "INSERT INTO operation_evidence(task_id, approach, verifier, facts) VALUES ($1, 'exact-snapshot', 'authoritative-version-read', $2) RETURNING id",
      [task.id, JSON.stringify({ versionId: memory.id })],
    )).rows[0]!;
    await db.query(`UPDATE tasks SET status = 'succeeded', operation_stage = 'VERIFIED_COMPLETE', verified_evidence_id = $2,
      output = '{}', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL WHERE id = $1`, [task.id, evidence.id]);

    assert.deepEqual(await migrate(db), migrations.slice(lastV3 + 1).map(({ version }) => version));
    assert.equal(await schemaIsCurrent(db), true);
    const result = await recall(db, principal, agent.id, "blue wing certificate", { validAt: null, knownAt: null });
    assert.equal(result.results[0]?.memory.id, memory.id);
    assert.equal((await operationDetails(db, principal, task.id)).evidence?.facts.versionId, memory.id);
    const child = await enqueueOperation(db, registry, principal, agent.id, { ...request, dependsOn: [task.id] });
    const claimed = await claimNext(db, "upgraded", 30_000);
    assert.equal(claimed?.id, child.task.id);
    await runOperation(db, claimed!, "upgraded", registry, new AbortController().signal);
    assert.equal((await operationDetails(db, principal, child.task.id)).task.operation_stage, "VERIFIED_COMPLETE");
  } finally {
    await drop();
  }
});

test("Phase 8 preserves populated Phase 6 operations, their evidence, and enabled schedules", async () => {
  const { db, drop } = await testDatabase({ applyMigrations: false });
  try {
    const migrations = await loadMigrations();
    const lastV6 = migrations.findIndex(({ version }) => version === "011_operation_schedules");
    await withTransaction(db, async (tx) => {
      await tx.query(`CREATE TABLE schema_migrations (
        version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
      for (const migration of migrations.slice(0, lastV6 + 1)) {
        await tx.query(migration.sql);
        await tx.query("INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
      }
    });
    const { token } = await bootstrapTenant(db, { tenantName: "Phase 6 tenant", ownerName: "Owner" });
    const principal = await authenticate(db, "Bearer " + token);
    const agent = await createAgent(db, principal, { name: "Previous planner", role: "Operator" });
    const memory = await legacyMemory(db, principal, agent.id, "Durable legacy handoff", "migration");
    const registry = createCapabilityRegistry();
    const request = { mode: "take_the_wheel", capability: "memory.verify", objective: "Verify the legacy handoff",
      parameters: { content: memory.content, source: memory.source } };
    const { task } = await enqueueOperation(db, registry, principal, agent.id, request);
    await legacyVerified(db, task.id, memory.id);
    const schedule = await scheduleOperation(db, registry, principal, agent.id, {
      ...request, idempotencyKey: "legacy-schedule", intervalSeconds: 60, firstRunAt: "2040-01-01T00:00:00Z",
    });
    assert.deepEqual(await migrate(db), migrations.slice(lastV6 + 1).map(({ version }) => version));
    assert.equal(await schemaIsCurrent(db), true);
    assert.equal((await operationDetails(db, principal, task.id)).evidence?.facts.versionId, memory.id);
    assert.equal((await operationSchedules(db, principal, agent.id))[0]?.id, schedule.id);
    assert.equal((await createObjective(db, registry, principal, agent.id, {
      goal: "Continue the existing handoff", idempotencyKey: "migrated-objective", allowedCapabilities: ["memory.verify"], acceptance: request,
    })).stage, "RECEIVED");
  } finally {
    await drop();
  }
});

test("Phase 10 upgrades populated release 015 and backfills provenance", async () => {
  const { db, drop } = await testDatabase({ applyMigrations: false });
  try {
    const migrations = await loadMigrations();
    const last = migrations.findIndex(({ version }) => version === "015_active_recovery");
    await withTransaction(db, async (tx) => {
      await tx.query(`CREATE TABLE schema_migrations (
        version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
      for (const migration of migrations.slice(0, last + 1).filter(({ version }) => version !== "013_hermes_planning")) {
        await tx.query(migration.sql);
        await tx.query("INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
      }
    });
    const { token } = await bootstrapTenant(db, { tenantName: "Phase 8 tenant", ownerName: "Owner" });
    const principal = await authenticate(db, "Bearer " + token);
    const agent = await createAgent(db, principal, { name: "Existing agent", role: "Operator" });
    const memory = (await db.query<{ id: string }>(`INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason,
      valid_from, recorded_from, recorded_by) VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, 'Pre-upgrade fact', 'legacy', 'Observation',
      clock_timestamp(), clock_timestamp(), $3) RETURNING id`, [principal.tenantId, agent.id, principal.principalId])).rows[0]!;
    await db.query("UPDATE memory_versions SET logical_id = id WHERE id = $1", [memory.id]);
    const pending = migrations.filter(({ version }, index) => version === "013_hermes_planning" || index > last).map(({ version }) => version);
    assert.ok(pending.includes("016_cognitive_memory"));
    assert.deepEqual(await migrate(db), pending);
    assert.equal(await schemaIsCurrent(db), true);
    const row = (await db.query("SELECT content, epistemic, origin_trust, derivation, erased_at FROM memory_versions WHERE id = $1", [memory.id])).rows[0];
    assert.deepEqual(row, { content: "Pre-upgrade fact", epistemic: "observation", origin_trust: "owner", derivation: "original", erased_at: null });
    const found = await recall(db, principal, agent.id, "Pre-upgrade fact", { validAt: null, knownAt: null });
    assert.equal(found.results[0]?.memory.id, memory.id, "memories without cognitive state stay retrievable");
    assert.deepEqual((await snapshot(db, principal, agent.id, { validAt: null, knownAt: null })).map((m) => m.id), [memory.id]);
  } finally {
    await drop();
  }
});

test("019 upgrades a populated production-history database (001-018): additive, checksummed, idempotent", async () => {
  const { db, drop } = await testDatabase({ applyMigrations: false });
  try {
    const migrations = await loadMigrations();
    const last = migrations.findIndex(({ version }) => version === "018_communications");
    assert.ok(last > 0);
    await withTransaction(db, async (tx) => {
      await tx.query(`CREATE TABLE schema_migrations (
        version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
      for (const migration of migrations.slice(0, last + 1)) {
        await tx.query(migration.sql);
        await tx.query("INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
      }
    });
    const { token } = await bootstrapTenant(db, { tenantName: "Release 6c69a0c tenant", ownerName: "Owner" });
    const principal = await authenticate(db, "Bearer " + token);
    const agent = await createAgent(db, principal, { name: "Existing agent", role: "Operator" });
    // A completed chat and a memory written as the deployed release (migrations 001-018) wrote them.
    const task = (await db.query<{ id: string }>(`INSERT INTO tasks (tenant_id, agent_id, kind, input, idempotency_key, at_most_once, runtime, requested_model, status, output, requested_by, finished_at)
      VALUES ($1, $2, 'chat', '{"message":"hi"}', gen_random_uuid()::text, false, 'echo', 'echo', 'succeeded', '{"answer":"hello"}', $3, clock_timestamp()) RETURNING id`,
      [principal.tenantId, agent.id, principal.principalId])).rows[0]!;
    const memory = await legacyMemory(db, principal, agent.id, "Fact recorded by release 018", "legacy");
    const dated = await legacyMemory(db, principal, agent.id, "I renewed the lease on 2024-03-15.", "legacy");
    const pending = migrations.slice(last + 1).map(({ version }) => version);
    assert.deepEqual(pending.slice(0, 2), ["019_usage_and_event_times", "020_agent_device_grants"]);
    assert.deepEqual(await migrate(db), pending);
    assert.deepEqual(await migrate(db), [], "a second run applies nothing");
    assert.equal(await schemaIsCurrent(db), true);
    assert.equal((await db.query("SELECT count(*)::int AS grants FROM agent_device_grants")).rows[0].grants, 0);
    const row = (await db.query("SELECT status, output, input_tokens, output_tokens, cost_usd FROM tasks WHERE id = $1", [task.id])).rows[0];
    assert.deepEqual(row, { status: "succeeded", output: { answer: "hello" }, input_tokens: null, output_tokens: null, cost_usd: null },
      "existing tasks are preserved and usage is not invented");
    const found = await recall(db, principal, agent.id, "Fact recorded by release 018", { validAt: null, knownAt: null });
    assert.equal(found.results[0]?.memory.id, memory.id);
    // Existing memories are backfilled with event times after the upgrade, with evidence.
    while (await backfillEventTimes(db) > 0);
    const times = (await db.query("SELECT version_id, basis, evidence FROM memory_event_times")).rows;
    assert.deepEqual(times.map((t) => [t.version_id, t.basis]), [[dated.id, "stated"]]);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM memory_event_scans")).rows[0].n, 2, "both memories scanned, one with no temporal expression");
    // Checksum validation: an edited, already-applied migration is refused.
    await db.query("UPDATE schema_migrations SET checksum = 'edited' WHERE version = '016_cognitive_memory'");
    await assert.rejects(migrate(db), /016_cognitive_memory was modified/);
    assert.equal(await schemaIsCurrent(db), false);
  } finally {
    await drop();
  }
});

test("021 upgrades a populated 001-020 database with existing vectors: they stay active and retrievable", async () => {
  const { db, drop } = await testDatabase({ applyMigrations: false });
  try {
    const migrations = await loadMigrations();
    const last = migrations.findIndex(({ version }) => version === "020_agent_device_grants");
    assert.ok(last > 0);
    await withTransaction(db, async (tx) => {
      await tx.query(`CREATE TABLE schema_migrations (
        version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
      for (const migration of migrations.slice(0, last + 1)) {
        await tx.query(migration.sql);
        await tx.query("INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
      }
    });
    const { token } = await bootstrapTenant(db, { tenantName: "Release ef617dd tenant", ownerName: "Owner" });
    const principal = await authenticate(db, "Bearer " + token);
    const agent = await createAgent(db, principal, { name: "Existing agent", role: "Operator" });
    const memory = await legacyMemory(db, principal, agent.id, "Vector written by release 020", "legacy");
    await db.query("UPDATE memory_versions SET embedding = '[1,0,0]', embedding_model = 'legacy-model' WHERE id = $1", [memory.id]);
    const before = (await db.query("SELECT to_jsonb(v) AS row FROM memory_versions v WHERE id = $1", [memory.id])).rows[0].row;
    const pending = migrations.slice(last + 1).map(({ version }) => version);
    assert.deepEqual(pending, ["021_embedding_versions", "022_model_routing_and_security", "023_chatgpt_voice_gateway"]);
    assert.deepEqual(await migrate(db), pending);
    assert.deepEqual(await migrate(db), []);
    assert.equal(await schemaIsCurrent(db), true);
    assert.deepEqual((await db.query("SELECT to_jsonb(v) AS row FROM memory_versions v WHERE id = $1", [memory.id])).rows[0].row, before,
      "the existing vector is untouched and stays the active one");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM embedding_activations")).rows[0].n, 0, "no activation is invented");
    assert.deepEqual((await getAgent(db, principal, agent.id)).model_fallbacks, [], "existing agents get no fallback models");
    const legacy = { model: "legacy-model", embed: async (t: string[]) => t.map(() => [1, 0, 0]) };
    const found = await recall(db, principal, agent.id, "vector", { validAt: null, knownAt: null }, { embedder: legacy });
    assert.equal(found.mode, "hybrid");
    assert.equal(found.results[0]?.memory.id, memory.id);
  } finally {
    await drop();
  }
});
