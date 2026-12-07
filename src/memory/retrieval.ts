import { getAgent } from "../agents/agents.ts";
import type { Db } from "../db/pool.ts";
import type { Principal } from "../identity/principals.ts";
import { rankMemories, tokenize, type RankedMemory, type RankingFactor } from "../lib/knowledge/retrieval-ranking.ts";
import { classifyTemporalIntent } from "../lib/knowledge/temporal-intent.ts";
import { text } from "../validate.ts";
import { embedQuery, toVectorLiteral, type Embedder } from "./embeddings.ts";
import { MEMORY_COLUMNS, type MemoryVersion, type TimePoint } from "./memory.ts";

export type RetrievalProfile = "balanced" | "semantic-first" | "dense";

export interface RecallOptions {
  limit?: number;
  profile?: RetrievalProfile;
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

const RRF_K = 20;
const CANDIDATES = 80;

const rankable = (m: MemoryVersion): RankableVersion => ({
  ...m,
  scope: m.scope,
  tags: [m.relation_subject, m.relation_predicate, m.relation_object, m.fact_key].filter((tag) => tag !== null),
  pinned: false,
  confidence: m.confidence,
  importanceScore: m.importance,
  valueScore: null,
  createdAt: m.recorded_from,
  validFrom: m.valid_from,
  validTo: m.valid_to,
});

/** Retrieve bounded candidates at one authorized bitemporal snapshot, then fuse ranks. */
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
  await getAgent(db, principal, agentId);

  let vectorUnavailable: string | null = options.embedder ? null : "no embedding model configured";
  let vector: string | null = null;
  let dimensions = 0;
  if (options.embedder) {
    try {
      const embedding = await embedQuery(options.embedder, principal.tenantId, agentId, q);
      vector = toVectorLiteral(embedding);
      dimensions = embedding.length;
    } catch (error) {
      const status = error instanceof Error ? /\bHTTP [45]\d{2}\b/.exec(error.message)?.[0] : undefined;
      vectorUnavailable = status ? `query embedding failed (${status})` : "query embedding failed";
    }
  }

  const tokens = tokenize(q);
  const profile = options.profile ?? "balanced";
  const identifiers = new Set(tokens.filter((token) => /[a-z]/.test(token) && /[._:-]|[0-9]/.test(token)));
  const runLexical = tokens.length > 0 && (profile !== "dense" || !vector);
  const { rows } = await db.query<MemoryVersion & { text_rank: number | null; distance: number | null }>(
    `WITH terms AS (
       SELECT quote_literal(lexeme) AS word,
              lead(quote_literal(lexeme)) OVER (ORDER BY positions[1]) AS next_word,
              lead(quote_literal(lexeme), 2) OVER (ORDER BY positions[1]) AS third_word
       FROM unnest(to_tsvector('english', $6))
       ORDER BY positions[1] LIMIT 40
     ),
     words AS MATERIALIZED (
       SELECT string_agg(word, ' | ')::tsquery AS any_term,
         CASE WHEN count(*) >= 5 THEN
           string_agg('(' || word || ' & ' || next_word || ' & ' || third_word || ')', ' | ')::tsquery
         END AS groups
       FROM terms
     ),
     focused AS MATERIALIZED (
       SELECT id, ts_rank(search_document, any_term, 32) AS text_rank
         FROM memory_versions CROSS JOIN words
        WHERE ${visibleWhere} AND search_document @@ groups
        ORDER BY text_rank DESC, recorded_from DESC, id LIMIT ${CANDIDATES}
     ),
     broad AS MATERIALIZED (
       SELECT id, ts_rank(search_document, any_term, 32) AS text_rank
         FROM memory_versions CROSS JOIN words
        WHERE (SELECT count(*) FROM focused) < 20
          AND ${visibleWhere} AND search_document @@ any_term
        ORDER BY text_rank DESC, recorded_from DESC, id LIMIT ${CANDIDATES}
     ),
     lexical AS (
       SELECT * FROM broad UNION ALL SELECT * FROM focused
       WHERE NOT EXISTS (SELECT 1 FROM broad WHERE broad.id = focused.id)
     ),
     semantic AS MATERIALIZED (
       SELECT id, distance FROM (
         SELECT id, CASE WHEN vector_dims(embedding) = $9 THEN embedding <=> $7::vector END AS distance
         FROM memory_versions
         WHERE ${visibleWhere} AND $7::vector IS NOT NULL AND embedding IS NOT NULL AND embedding_model = $8
       ) scored
       WHERE distance <= $10 ORDER BY distance, id LIMIT ${CANDIDATES}
     ),
     matches AS (
       SELECT id, lexical.text_rank, semantic.distance FROM lexical FULL JOIN semantic USING (id)
     )
     SELECT ${MEMORY_COLUMNS}, text_rank, distance
       FROM matches JOIN memory_versions USING (id)`,
    [principal.tenantId, agentId, validAt, temporal.knownAt, mode === "historical",
      // Keep original forms for PostgreSQL's stemmer. The normalized tokens only detect empty queries.
      runLexical ? q : "", vector, options.embedder?.model ?? null, dimensions, options.maxVectorDistance ?? 0.35],
  );

  const byId = new Map<string, RankableVersion>();
  for (const { text_rank: _textRank, distance: _distance, ...memory } of rows) byId.set(memory.id, rankable(memory));
  const textMatches = rows.filter((row) => row.text_rank !== null);
  const exact = rankMemories(q, textMatches.map((row) => byId.get(row.id)!), {
    limit: CANDIDATES, relativeFloor: 0.6, now: at.knownAt?.getTime(), temporalIntent: mode, asOf: validAt,
  });
  const stemmed = textMatches.sort((a, b) => b.text_rank! - a.text_rank! || a.id.localeCompare(b.id));
  const semantic = rows.filter((row) => row.distance !== null)
    .sort((a, b) => a.distance! - b.distance! || a.id.localeCompare(b.id));
  if (!semantic.length && !vectorUnavailable) vectorUnavailable = "no embedded memory within distance";

  const fused = new Map<string, { score: number; factors: RankingFactor[] }>();
  const add = (id: string, rank: number, name: string, weight: number, detail: string) => {
    const entry = fused.get(id) ?? { score: 0, factors: [] };
    const contribution = weight / (RRF_K + rank + 1);
    entry.score += contribution;
    entry.factors.push({ name, weight, score: contribution, detail });
    fused.set(id, entry);
  };
  const crowded = semantic.length >= CANDIDATES && semantic[9]!.distance! - semantic[0]!.distance! < 0.01;
  // One semantic signal can compete with two correlated lexical rankings.
  // Explicit identifiers and dated queries keep their lexical evidence weight.
  const preferSemantic = profile === "semantic-first" && semantic.length >= limit && !crowded
    && !identifiers.size && mode === "current" && !temporal.knownAt;
  const lexicalWeight = preferSemantic ? 0.4 : 1;
  exact.forEach((r, i) => add(r.memory.id, i, "lexical_rank", lexicalWeight, `rank ${i + 1}, score ${r.score.toFixed(3)}`));
  stemmed.forEach((r, i) => add(r.id, i, "full_text_rank", 0.7 * lexicalWeight, `rank ${i + 1}`));
  const semanticWeight = exact.length && crowded ? 0.25 : 1;
  // Equal cosine scores carry equal evidence. Stable IDs break final ties only.
  let vectorRank = 0;
  semantic.forEach((r, i) => {
    if (i && r.distance! - semantic[vectorRank]!.distance! > 1e-6) vectorRank = i;
    add(r.id, vectorRank, "vector_rank", semanticWeight, `rank ${vectorRank + 1}, cosine distance ${r.distance!.toFixed(3)}`);
  });

  const logicalIds = new Set<string>();
  const results: RecallResult["results"] = [];
  for (const [id, { score, factors }] of [...fused].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))) {
    const memory = byId.get(id)!;
    if (mode !== "historical" && logicalIds.has(memory.logical_id)) continue;
    logicalIds.add(memory.logical_id);
    results.push({ memory, score, factors });
    if (results.length >= limit) break;
  }
  return { mode: semantic.length ? "hybrid" : "lexical", vectorUnavailable, results: results.slice(0, limit), temporal };
}

const visibleWhere = `tenant_id = $1 AND fact_namespace IN ($1, $2)
  AND (agent_id = $2 OR scope = 'organization')
  AND valid_from <= coalesce($3, statement_timestamp())
  AND (CASE WHEN $5::boolean THEN valid_to <= coalesce($3, statement_timestamp()) AND kind <> 'working'
       ELSE valid_to IS NULL OR valid_to > coalesce($3, statement_timestamp()) END)
  AND recorded_from <= coalesce($4, statement_timestamp())
  AND (recorded_to IS NULL OR recorded_to > coalesce($4, statement_timestamp()))`;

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

