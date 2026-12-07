import type { Db, Queryable } from "../db/pool.ts";
import type { Principal } from "../identity/principals.ts";
import { rankMemories, tokenize, type RankedMemory, type RankingFactor } from "../lib/knowledge/retrieval-ranking.ts";
import { classifyTemporalIntent } from "../lib/knowledge/temporal-intent.ts";
import { text } from "../validate.ts";
import { toVectorLiteral, type Embedder } from "./embeddings.ts";
import { snapshot, type MemoryVersion, type TimePoint } from "./memory.ts";

export interface RecallOptions {
  limit?: number;
  embedder?: Embedder | null;
  /** Cosine distance above which a vector match is not considered relevant. Not yet benchmarked. */
  maxVectorDistance?: number;
}

export interface RecallResult {
  mode: "hybrid" | "lexical";
  /** Why vector retrieval did not contribute, when it did not. */
  vectorUnavailable: string | null;
  results: RankedMemory<RankableVersion>[];
  temporal: { mode: "current" | "as_of" | "historical"; validAt: Date | null; knownAt: Date | null };
}

type RankableVersion = MemoryVersion & {
  scope: string;
  tags: string[];
  pinned: boolean;
  confidence: number | null;
  importanceScore: number | null;
  valueScore: null;
  createdAt: Date;
  validFrom: Date;
  validTo: Date | null;
};

const RRF_K = 60;
const CANDIDATES = 50;

const rankable = (m: MemoryVersion): RankableVersion => ({
  ...m,
  scope: m.scope,
  tags: [m.relation_subject, m.relation_predicate, m.relation_object].filter((tag) => tag !== null),
  pinned: false,
  confidence: m.confidence,
  importanceScore: m.importance,
  valueScore: null,
  createdAt: m.recorded_from,
  validFrom: m.valid_from,
  validTo: m.valid_to,
});

/**
 * Hybrid recall over exactly what the caller may see at the requested instants.
 *
 * Lexical ranking is Sentinel's query-aware ranker. Vector ranking is exact
 * cosine search over versions embedded with the configured model. The two
 * lists are fused with reciprocal-rank fusion, so neither score scale has to
 * be calibrated against the other. When no embedder is configured, the query
 * cannot be embedded, or nothing is embedded yet, the result says so and is
 * lexical only — it never claims to be semantic when it was not.
 */
export async function recall(
  db: Db,
  principal: Principal,
  agentId: string,
  query: unknown,
  at: TimePoint,
  options: RecallOptions = {},
): Promise<RecallResult> {
  const q = text(query, "Query");
  const limit = options.limit ?? 10;
  const inferred = classifyTemporalIntent(q);
  const validAt = at.validAt ?? inferred.asOf;
  const mode = validAt ? "as_of" : inferred.intent === "historical" ? "historical" : "current";
  const temporal = { mode, validAt, knownAt: at.knownAt } as const;
  const visible = await snapshot(db, principal, agentId, temporal, { priorValidity: mode === "historical" });
  const lexical = tokenize(q).length ? rankMemories(q, visible.map(rankable), {
    limit: CANDIDATES, relativeFloor: 0.6, now: at.knownAt?.getTime(), temporalIntent: mode, asOf: validAt,
  }) : [];

  let vectorUnavailable: string | null = null;
  let vector: { id: string; distance: number }[] = [];
  if (!options.embedder) vectorUnavailable = "no embedding model configured";
  else {
    if (visible.length) {
      try {
        const [embedding] = await options.embedder.embed([q]);
        if (!embedding) throw new Error("Missing query embedding");
        vector = await nearest(db, visible.map((row) => row.id), embedding, options.embedder.model, options.maxVectorDistance ?? 0.35);
      } catch (error) {
        const status = error instanceof Error ? /\bHTTP [45]\d{2}\b/.exec(error.message)?.[0] : undefined;
        vectorUnavailable = status ? `query embedding failed (${status})` : "query embedding failed";
      }
    }
    if (!vector.length && !vectorUnavailable) vectorUnavailable = "no embedded memory within distance";
  }

  const byId = new Map(visible.map((m) => [m.id, m]));
  const fused = new Map<string, { score: number; factors: RankingFactor[] }>();
  const add = (id: string, rank: number, name: string, detail: string) => {
    const entry = fused.get(id) ?? { score: 0, factors: [] };
    const contribution = 1 / (RRF_K + rank + 1);
    entry.score += contribution;
    entry.factors.push({ name, weight: 1, score: contribution, detail });
    fused.set(id, entry);
  };
  lexical.forEach((r, i) => add(r.memory.id, i, "lexical_rank", `rank ${i + 1}, score ${r.score.toFixed(3)}`));
  vector.forEach((r, i) => add(r.id, i, "vector_rank", `rank ${i + 1}, cosine distance ${r.distance.toFixed(3)}`));

  const results = [...fused.entries()]
    .filter(([id]) => byId.has(id))
    .sort((x, y) => y[1].score - x[1].score || x[0].localeCompare(y[0]))
    .slice(0, limit)
    .map(([id, { score, factors }]) => ({ memory: rankable(byId.get(id)!), score, factors }));
  return { mode: vector.length > 0 ? "hybrid" : "lexical", vectorUnavailable, results, temporal };
}

async function nearest(
  q: Queryable,
  visibleIds: string[],
  embedding: number[],
  model: string,
  maxDistance: number,
): Promise<{ id: string; distance: number }[]> {
  const { rows } = await q.query<{ id: string; distance: number }>(
    `SELECT id, distance FROM (
        SELECT id, CASE WHEN vector_dims(embedding) = $4 THEN embedding <=> $2::vector END AS distance
          FROM memory_versions WHERE id = ANY($1::uuid[]) AND embedding_model = $3
      ) ranked
      WHERE distance <= $5 ORDER BY distance, id LIMIT ${CANDIDATES}`,
    [visibleIds, toVectorLiteral(embedding), model, embedding.length, maxDistance],
  );
  return rows;
}

/**
 * Embed versions that have no vector yet. Runs in the worker, never in the
 * request path, so an embedding outage can delay semantic recall but cannot
 * fail an observation. Returns how many rows were embedded.
 */
export async function backfillEmbeddings(db: Db, embedder: Embedder, batch = 32): Promise<number> {
  const { rows } = await db.query<{ id: string; content: string }>(
    `SELECT id, content FROM memory_versions WHERE embedding IS NULL ORDER BY recorded_from LIMIT $1`,
    [batch],
  );
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map((r) => r.content));
  let written = 0;
  for (const [i, row] of rows.entries()) {
    const result = await db.query(
      "UPDATE memory_versions SET embedding = $1::vector, embedding_model = $2 WHERE id = $3 AND embedding IS NULL",
      [toVectorLiteral(vectors[i]!), embedder.model, row.id],
    );
    written += result.rowCount ?? 0;
  }
  return written;
}

