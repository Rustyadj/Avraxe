import { randomBytes } from "node:crypto";
import pg from "pg";
import { createPool, type Db } from "../src/db/pool.ts";
import { migrate } from "../src/db/migrate.ts";
import { authenticate, bootstrapTenant, type Principal } from "../src/identity/principals.ts";

/**
 * Each test file gets its own throwaway database on the server named by
 * AVRAXE_TEST_DATABASE_URL, created fresh, migrated, and dropped afterwards.
 * Tests never touch a database they did not create.
 */
export async function testDatabase({ applyMigrations = true } = {}): Promise<{ db: Db; url: string; drop: () => Promise<void> }> {
  const admin = process.env.AVRAXE_TEST_DATABASE_URL;
  if (!admin) throw new Error("Set AVRAXE_TEST_DATABASE_URL to a disposable Postgres server (pgvector required)");
  const name = "avraxe_test_" + randomBytes(6).toString("hex");
  const control = new pg.Client({ connectionString: admin });
  await control.connect();
  await control.query(`CREATE DATABASE ${name}`);
  await control.end();
  const url = new URL(admin);
  url.pathname = "/" + name;
  const db = createPool(url.toString(), 20);
  if (applyMigrations) await migrate(db);
  return {
    db,
    url: url.toString(),
    async drop() {
      await db.end();
      const c = new pg.Client({ connectionString: admin });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

export async function tenant(db: Db, name = "Tenant"): Promise<{ principal: Principal; token: string }> {
  const { token } = await bootstrapTenant(db, { tenantName: name, ownerName: name + " owner" });
  return { principal: await authenticate(db, "Bearer " + token), token };
}
