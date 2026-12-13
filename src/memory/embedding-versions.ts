import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { toVectorLiteral, type Embedder } from "./embeddings.ts";

/**
 * Versioned embeddings (migration 021).
 *
 * memory_versions.embedding always holds the ACTIVE model's vector, so retrieval, the
 * per-model HNSW index and erasure keep working unchanged. memory_embeddings holds every
 * other configured model: the target being backfilled before activation, and the previous
 * model kept for rollback. Vectors are only compared within one model: retrieval filters
 * by embedding_model, and the query is embedded by the same model it is compared against.
 */

/** The active model recorded by the last activation, or null when none has happened. */
export async function activeEmbeddingModel(db: Queryable): Promise<string | null> {
  const { rows } = await db.query<{ model: string }>("SELECT model FROM embedding_activations ORDER BY id DESC LIMIT 1");
  return rows[0]?.model ?? null;
}

/**
 * An Embedder that delegates to whichever configured model is active in the database.
 * Callers that need one model for a whole operation take snapshot() once.
 */
export class ModelSwitchingEmbedder implements Embedder {
  readonly #models: Map<string, Embedder>;
  readonly #primary: Embedder;
  #active: Embedder;
  #unconfigured: string | null = null;

  constructor(primary: Embedder, others: Embedder[] = []) {
    this.#primary = primary;
    this.#active = primary;
    this.#models = new Map([primary, ...others].map((e) => [e.model, e]));
    if (this.#models.size !== others.length + 1) throw new Error("Configured embedding models must be distinct");
  }

  get model() { return this.#active.model; }
  /** Configured models other than the active one: these are kept backfilled in memory_embeddings. */
  get inactive(): Embedder[] { return [...this.#models.values()].filter((e) => e !== this.#active); }
  /** Set when the database names an active model this process is not configured for. */
  get unconfiguredActiveModel() { return this.#unconfigured; }
  snapshot(): Embedder { return this.#active; }
  embed(texts: string[], signal?: AbortSignal) { return this.#active.embed(texts, signal); }
  embedQueries(texts: string[], signal?: AbortSignal) {
    const e = this.#active;
    return e.embedQueries ? e.embedQueries(texts, signal) : e.embed(texts, signal);
  }

  /** Reread the active model. An activation for a model not configured here keeps the primary. */
  async refresh(db: Queryable): Promise<string> {
    const recorded = await activeEmbeddingModel(db);
    const next = recorded === null ? this.#primary : this.#models.get(recorded);
    this.#unconfigured = recorded !== null && !next ? recorded : null;
    this.#active = next ?? this.#primary;
    return this.#active.model;
  }
}

/** Resolve a possibly switching embedder to one concrete model for the duration of a call. */
export const embedderSnapshot = (embedder: Embedder | null | undefined): Embedder | null =>
  embedder ? (embedder instanceof ModelSwitchingEmbedder ? embedder.snapshot() : embedder) : null;

/**
 * Embed one batch of live versions that have no vector for `embedder.model`, neither in the
 * active column nor staged. Resumable: progress is the rows themselves, so a restart, crash
 * or redeploy continues where it stopped and never re-embeds what is already stored.
 */
export async function reembedBatch(db: Queryable, embedder: Embedder, batch = 32): Promise<number> {
  const { rows } = await db.query<{ id: string; tenant_id: string; content: string }>(
    `SELECT v.id, v.tenant_id, v.content FROM memory_versions v
      WHERE v.erased_at IS NULL AND v.embedding_model IS DISTINCT FROM $2
        AND NOT EXISTS (SELECT 1 FROM memory_embeddings e WHERE e.version_id = v.id AND e.model = $2)
      ORDER BY v.recorded_from, v.id LIMIT $1`,
    [batch, embedder.model],
  );
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map((r) => r.content));
  if (vectors.length !== rows.length) throw new Error("Embedding count does not match the batch");
  const dimensions = vectors[0]!.length;
  if (vectors.some((v) => v.length !== dimensions)) throw new Error("A model returned vectors of different dimensions");
  const { rowCount } = await db.query(
    `INSERT INTO memory_embeddings (tenant_id, version_id, model, dimensions, embedding)
     SELECT r.tenant_id, r.id, $1, $2, r.embedding::vector
       FROM unnest($3::uuid[], $4::uuid[], $5::text[]) AS r(tenant_id, id, embedding)
       JOIN memory_versions v ON v.id = r.id AND v.erased_at IS NULL
     ON CONFLICT (version_id, model) DO NOTHING`,
    [embedder.model, dimensions, rows.map((r) => r.tenant_id), rows.map((r) => r.id), vectors.map(toVectorLiteral)],
  );
  return rowCount ?? 0;
}

export type EmbeddingCoverage = { model: string; live: number; covered: number; remaining: number; dimensions: number[] };

/** How many live versions have a vector for `model`, active or staged. */
export async function embeddingCoverage(db: Queryable, model: string): Promise<EmbeddingCoverage> {
  const { rows } = await db.query<{ live: number; covered: number; dims: number[] | null }>(
    `WITH live AS (SELECT id, embedding_model, embedding FROM memory_versions WHERE erased_at IS NULL)
     SELECT (SELECT count(*) FROM live)::int AS live,
            (SELECT count(*) FROM live l WHERE l.embedding_model = $1
               OR EXISTS (SELECT 1 FROM memory_embeddings e WHERE e.version_id = l.id AND e.model = $1))::int AS covered,
            (SELECT array_agg(DISTINCT d) FROM (
               SELECT vector_dims(embedding) AS d FROM live WHERE embedding_model = $1
               UNION SELECT dimensions FROM memory_embeddings WHERE model = $1) s) AS dims`,
    [model],
  );
  const r = rows[0]!;
  return { model, live: r.live, covered: r.covered, remaining: r.live - r.covered, dimensions: r.dims ?? [] };
}

export type Activation = { model: string; previousModel: string | null; versions: number; archived: number; dimensions: number };

/**
 * Make `model` the active model. Refused unless every live version has a vector for it, of one
 * dimension. In one transaction: the outgoing active vectors are archived to memory_embeddings
 * (so rollback needs no re-embedding), the target vectors move into the active column, and the
 * activation is recorded. Rollback is activating the previous model again.
 */
export async function activateEmbeddingModel(db: Db, model: string, actor: string,
  reason: "activate" | "rollback" = "activate"): Promise<Activation> {
  return withTransaction(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('embedding-activation', 0))");
    // Writers that embed new memories take row locks; block them for the swap so the
    // coverage check and the swap see the same set of versions.
    await tx.query("LOCK TABLE memory_embeddings IN EXCLUSIVE MODE");
    await tx.query("LOCK TABLE memory_versions IN SHARE ROW EXCLUSIVE MODE");
    const coverage = await embeddingCoverage(tx, model);
    if (coverage.remaining > 0) {
      throw new Error(`${coverage.remaining} of ${coverage.live} live memories have no ${model} vector yet; activation refused`);
    }
    if (coverage.dimensions.length > 1) throw new Error(`${model} vectors have mixed dimensions ${coverage.dimensions.join(", ")}`);
    const previous = (await activeEmbeddingModel(tx)) ?? (await tx.query<{ m: string }>(
      `SELECT embedding_model AS m FROM memory_versions WHERE embedding_model IS NOT NULL AND embedding_model <> $1
        GROUP BY 1 ORDER BY count(*) DESC LIMIT 1`, [model])).rows[0]?.m ?? null;
    const archived = await tx.query(
      `INSERT INTO memory_embeddings (tenant_id, version_id, model, dimensions, embedding)
       SELECT tenant_id, id, embedding_model, vector_dims(embedding), embedding FROM memory_versions
        WHERE erased_at IS NULL AND embedding IS NOT NULL AND embedding_model <> $1
       ON CONFLICT (version_id, model) DO UPDATE SET embedding = EXCLUDED.embedding, dimensions = EXCLUDED.dimensions`,
      [model],
    );
    const moved = await tx.query(
      `UPDATE memory_versions v SET embedding = e.embedding, embedding_model = e.model
         FROM memory_embeddings e WHERE e.version_id = v.id AND e.model = $1 AND v.erased_at IS NULL`,
      [model],
    );
    await tx.query("DELETE FROM memory_embeddings WHERE model = $1", [model]);
    const dimensions = coverage.dimensions[0] ?? 0;
    await tx.query(
      `INSERT INTO embedding_activations (model, previous_model, dimensions, versions, archived, actor, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [model, previous, Math.max(dimensions, 1), moved.rowCount ?? 0, archived.rowCount ?? 0, actor, reason],
    );
    return { model, previousModel: previous, versions: moved.rowCount ?? 0, archived: archived.rowCount ?? 0, dimensions };
  });
}

/** Reactivate the model the last activation replaced. Its vectors are still archived. */
export async function rollbackEmbeddingModel(db: Db, actor: string): Promise<Activation> {
  const { rows } = await db.query<{ previous_model: string | null }>(
    "SELECT previous_model FROM embedding_activations ORDER BY id DESC LIMIT 1");
  const previous = rows[0]?.previous_model;
  if (!previous) throw new Error("No earlier embedding model to roll back to");
  return activateEmbeddingModel(db, previous, actor, "rollback");
}

/** Storage used by each model's vectors, active and staged. */
export async function embeddingStorage(db: Queryable) {
  const { rows } = await db.query<{ model: string; place: string; vectors: number; bytes: string }>(
    `SELECT embedding_model AS model, 'active' AS place, count(*)::int AS vectors, sum(pg_column_size(embedding))::text AS bytes
       FROM memory_versions WHERE embedding IS NOT NULL GROUP BY 1
     UNION ALL
     SELECT model, 'staged', count(*)::int, sum(pg_column_size(embedding))::text FROM memory_embeddings GROUP BY 1
     ORDER BY 1, 2`);
  return rows.map((r) => ({ ...r, bytes: Number(r.bytes) }));
}
