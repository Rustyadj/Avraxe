import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type { Db } from "./pool.ts";
import { withTransaction } from "./pool.ts";

const MIGRATIONS_DIR = new URL("./migrations/", import.meta.url);
// Arbitrary constant: serialises concurrent migrators (app + worker starting together).
const MIGRATION_LOCK = 7_301_957_224;

export interface Migration {
  version: string;
  sql: string;
  checksum: string;
}

export async function loadMigrations(): Promise<Migration[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  return Promise.all(
    files.map(async (file) => {
      const sql = await readFile(new URL(file, MIGRATIONS_DIR), "utf8");
      return { version: file.replace(/\.sql$/, ""), sql, checksum: createHash("sha256").update(sql).digest("hex") };
    }),
  );
}

/**
 * Apply pending migrations, each in its own transaction, under an advisory lock.
 * Refuses to run if an already-applied migration's file was edited: migrations
 * are additive and history is never rewritten.
 */
export async function migrate(db: Db): Promise<string[]> {
  const migrations = await loadMigrations();
  const lock = await db.connect();
  try {
    await lock.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await lock.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
    const { rows } = await lock.query<{ version: string; checksum: string }>("SELECT version, checksum FROM schema_migrations");
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const [version] of applied) {
      if (!migrations.some((m) => m.version === version)) throw new Error(`Applied migration ${version} is missing from disk`);
    }
    const ran: string[] = [];
    for (const migration of migrations) {
      const existing = applied.get(migration.version);
      if (existing !== undefined) {
        if (existing !== migration.checksum) throw new Error(`Applied migration ${migration.version} was modified`);
        continue;
      }
      await withTransaction(db, async (tx) => {
        await tx.query(migration.sql);
        await tx.query("INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)", [migration.version, migration.checksum]);
      });
      ran.push(migration.version);
    }
    return ran;
  } finally {
    await lock.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => undefined);
    lock.release();
  }
}

/** True when every migration on disk is applied with a matching checksum. */
export async function schemaIsCurrent(db: Db): Promise<boolean> {
  const migrations = await loadMigrations();
  const { rows } = await db.query<{ version: string; checksum: string }>(
    "SELECT version, checksum FROM schema_migrations",
  ).catch(() => ({ rows: [] as { version: string; checksum: string }[] }));
  const applied = new Map(rows.map((r) => [r.version, r.checksum]));
  return migrations.every((m) => applied.get(m.version) === m.checksum);
}
