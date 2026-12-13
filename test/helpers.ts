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
  const url = new URL(admin);
  url.pathname = "/" + name;
  const control = new pg.Client({ connectionString: admin });
  try {
    await control.connect();
    await control.query(`CREATE DATABASE ${name}`);
  } finally {
    await control.end();
  }
  const db = createPool(url.toString(), 20);
  async function drop() {
    try {
      await db.end();
    } finally {
      const cleanup = new pg.Client({ connectionString: admin });
      try {
        await cleanup.connect();
        await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    }
  }
  try {
    if (applyMigrations) await migrate(db);
  } catch (error) {
    try {
      await drop();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Test database setup and cleanup failed");
    }
    throw error;
  }
  return { db, url: url.toString(), drop };
}

export async function tenant(db: Db, name = "Tenant"): Promise<{ principal: Principal; token: string }> {
  const { token } = await bootstrapTenant(db, { tenantName: name, ownerName: name + " owner" });
  return { principal: await authenticate(db, "Bearer " + token), token };
}
