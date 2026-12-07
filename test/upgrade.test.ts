import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMigrations, migrate, schemaIsCurrent } from "../src/db/migrate.ts";
import { withTransaction } from "../src/db/pool.ts";
import { getTask } from "../src/execution/tasks.ts";
import { authenticate, bootstrapTenant } from "../src/identity/principals.ts";
import { experienceCalibration, snapshot } from "../src/memory/memory.ts";
import { testDatabase } from "./helpers.ts";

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
