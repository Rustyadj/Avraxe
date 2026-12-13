import type pg from "pg";
import { createHash } from "node:crypto";
import { getAgent } from "../agents/agents.ts";
import type { Db } from "../db/pool.ts";
import type { Principal } from "../identity/principals.ts";
import { rankMemories, tokenize, type RankedMemory, type RankingFactor } from "../lib/knowledge/retrieval-ranking.ts";
import { classifyTemporalIntent } from "../lib/knowledge/temporal-intent.ts";
import { eventClauses, relativeWindow } from "../lib/knowledge/event-time.ts";
import type { Reranker } from "./rerank.ts";
import { text } from "../validate.ts";
import { embedQuery, toVectorLiteral, type Embedder } from "./embeddings.ts";
import { embedderSnapshot } from "./embedding-versions.ts";
import { MEMORY_COLUMNS, type MemoryVersion, type TimePoint } from "./memory.ts";
import { ACTIVE_MEMORY } from "../cognition/store.ts";
import type { Queryable } from "../db/pool.ts";

export type RetrievalProfile = "balanced" | "semantic-first" | "dense";

export interface RecallOptions {
  limit?: number;
  profile?: RetrievalProfile;
  embedder?: Embedder | null;
  /** Cosine distance above which a vector match is not considered relevant. Not yet benchmarked. */
  maxVectorDistance?: number;
  /** Restrict to memory kinds (e.g. failure patterns surfaced before similar work). */
  kinds?: string[];
  /** Count this retrieval in memory_state (access is tracked separately from usefulness). */
  trackAccess?: boolean;
  /** Use an approximate HNSW index when one exists for the embedding model (default true). */
  approximate?: boolean;
  /**
   * Relative-time windows and multi-event decomposition. Off by default: on full LongMemEval it
   * did not improve temporal evidence recall beyond run-to-run noise (docs/PHASE9_RESULTS.md),
   * because session dates are not event dates.
   */
  eventReasoning?: boolean;
  /** Second-stage cross-encoder over the top fused candidates. */
  reranker?: Reranker | null;
  /** With eventReasoning, expand in-window evidence through the named entities it mentions (default true). */
  entityExpansion?: boolean;
  /** How many fused candidates the reranker scores (default 30). */
  rerankDepth?: number;
}

export interface RecallResult {
  mode: "hybrid" | "lexical";
  /** Why vector retrieval did not contribute, when it did not. */
  vectorUnavailable: string | null;
  results: RankedMemory<RankableVersion>[];
  temporal: { mode: "current" | "as_of" | "historical"; validAt: Date | null; knownAt: Date | null };
  approximate?: boolean;
  /** Why the reranker did not contribute, when one was configured. */
  rerankUnavailable?: string | null;
  /** The relative-time window applied, and event sub-queries merged, when any. */
  events?: { window: { from: Date; to: Date; cue: string } | null; clauses: string[]; eventCandidates?: number };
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
  // One model for the whole request: the query vector is only compared with that model's vectors.
  if (options.embedder) options = { ...options, embedder: embedderSnapshot(options.embedder) };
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
  const index = vector && options.approximate !== false ? await vectorIndex(db, options.embedder!.model, dimensions) : null;
  const exactSemantic = `SELECT id, distance FROM (
         SELECT id, CASE WHEN vector_dims(embedding) = $9 THEN embedding <=> $7::vector END AS distance
         FROM memory_versions
         WHERE ${visibleWhere} AND $7::vector IS NOT NULL AND embedding IS NOT NULL AND embedding_model = $8
       ) scored
       WHERE distance <= $10 ORDER BY distance, id LIMIT ${CANDIDATES}`;
  const indexedSemantic = index ? `SELECT id, distance FROM (
         SELECT id, (embedding::vector(${dimensions})) <=> $7::vector(${dimensions}) AS distance
           FROM memory_versions
          WHERE ${visibleWhere} AND $7::vector IS NOT NULL AND ${index.predicate} AND $8::text IS NOT NULL AND $9::int > 0
          ORDER BY (embedding::vector(${dimensions})) <=> $7::vector(${dimensions}) LIMIT ${CANDIDATES}
       ) nearest WHERE distance <= $10` : exactSemantic;
  const candidateSql = (semanticSql: string) =>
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
         END AS groups,
         -- Minimum-should-match: any two distinct terms. A broad any-term match on common words can
         -- touch a third of a large store and rank every row; two terms bound that by an order of magnitude.
         CASE WHEN count(*) >= 3 THEN (
           SELECT string_agg('(' || a.word || ' & ' || b.word || ')', ' | ')::tsquery
             FROM (SELECT DISTINCT word FROM terms LIMIT 12) a JOIN (SELECT DISTINCT word FROM terms LIMIT 12) b ON a.word < b.word)
         END AS pairs
       FROM terms
     ),
     focused AS MATERIALIZED (
       SELECT id, ts_rank(search_document, any_term, 32) AS text_rank
         FROM memory_versions CROSS JOIN words
        WHERE ${visibleWhere} AND search_document @@ groups
        ORDER BY text_rank DESC, recorded_from DESC, id LIMIT ${CANDIDATES}
     ),
     paired AS MATERIALIZED (
       SELECT id, ts_rank(search_document, any_term, 32) AS text_rank
         FROM memory_versions CROSS JOIN words
        WHERE (SELECT count(*) FROM focused) < 20 AND words.pairs IS NOT NULL
          AND ${visibleWhere} AND search_document @@ words.pairs
        ORDER BY text_rank DESC, recorded_from DESC, id LIMIT ${CANDIDATES}
     ),
     broad AS MATERIALIZED (
       SELECT id, ts_rank(search_document, any_term, 32) AS text_rank
         FROM memory_versions CROSS JOIN words
        WHERE (SELECT count(*) FROM focused) + (SELECT count(*) FROM paired) < 20
          AND ${visibleWhere} AND search_document @@ any_term
        ORDER BY text_rank DESC, recorded_from DESC, id LIMIT ${CANDIDATES}
     ),
     lexical AS (
       SELECT DISTINCT ON (id) id, text_rank FROM (
         SELECT * FROM broad UNION ALL SELECT * FROM paired UNION ALL SELECT * FROM focused) tiers
       ORDER BY id, text_rank DESC
     ),
     semantic AS MATERIALIZED (${semanticSql}),
     matches AS (
       SELECT id, lexical.text_rank, semantic.distance FROM lexical FULL JOIN semantic USING (id)
     )
     SELECT ${MEMORY_COLUMNS}, text_rank, distance
       FROM matches JOIN memory_versions USING (id)`;
  const params = [principal.tenantId, agentId, validAt, temporal.knownAt, mode === "historical",
    // Keep original forms for PostgreSQL's stemmer. The normalized tokens only detect empty queries.
    runLexical ? q : "", vector, options.embedder?.model ?? null, dimensions, options.maxVectorDistance ?? 0.35, options.kinds ?? null];
  let usedApproximate = Boolean(index);
  let rows = index ? await withIterativeScan(db, candidateSql(indexedSemantic), params)
    : (await db.query<RecallRow>(candidateSql(exactSemantic), params)).rows;
  // A shared approximate index can miss a tenant or historical slice entirely.
  // Use the authoritative scoped scan before declaring zero semantic matches.
  if (index && !rows.some(({ distance }) => distance !== null)) {
    rows = (await db.query<RecallRow>(candidateSql(exactSemantic), params)).rows;
    usedApproximate = false;
  }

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

  // A relative or named reference ("5 days ago", "last Saturday", "in March") names a window
  // anchored at the question's instant. Memories whose extracted event time overlaps it are
  // generated as candidates of their own, ranked by text and vector similarity within the
  // window: most temporal misses never reach the unrestricted candidate lists, so a boost
  // inside those lists cannot recover them. Event time, not valid time: a conversation's date
  // is when something was said, not when it happened.
  const window = options.eventReasoning !== true ? null : relativeWindow(q, validAt ?? at.knownAt ?? new Date());
  let eventCandidates = 0;
  if (window) {
    const timedSql = `WITH terms AS (
         SELECT quote_literal(lexeme) AS word FROM unnest(to_tsvector('english', $6)) LIMIT 40),
       words AS MATERIALIZED (SELECT string_agg(word, ' | ')::tsquery AS any_term FROM terms),
       timed AS (
         SELECT version_id, max(confidence) AS event_confidence FROM memory_event_times
          WHERE tenant_id = $1 AND event_from < $13 AND event_to > $12 GROUP BY version_id)
       SELECT ${MEMORY_COLUMNS}, timed.event_confidence,
              CASE WHEN words.any_term IS NOT NULL THEN ts_rank(search_document, words.any_term, 32) END AS text_rank,
              CASE WHEN $7::vector IS NOT NULL AND embedding_model = $8 AND vector_dims(embedding) = $9 THEN embedding <=> $7::vector END AS distance
         FROM memory_versions JOIN timed ON timed.version_id = memory_versions.id CROSS JOIN words
        WHERE ${visibleWhere} AND $10::float8 IS NOT NULL
        LIMIT 2000`;
    const timed = (await db.query<RecallRow & { event_confidence: number }>(timedSql, [...params.slice(0, 6), vector, options.embedder?.model ?? null,
      dimensions, options.maxVectorDistance ?? 0.35, options.kinds ?? null, window.from, window.to])).rows;
    const byText = [...timed].filter((r) => r.text_rank).sort((a, b) => b.text_rank! - a.text_rank! || a.id.localeCompare(b.id));
    const byVector = [...timed].filter((r) => r.distance !== null).sort((a, b) => a.distance! - b.distance! || a.id.localeCompare(b.id));
    const within = new Map<string, number>();
    byText.forEach((r, i) => within.set(r.id, (within.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
    byVector.forEach((r, i) => within.set(r.id, (within.get(r.id) ?? 0) + 1 / (RRF_K + i + 1)));
    const confidence = new Map(timed.map((r) => [r.id, r.event_confidence]));
    const ranked = [...within].map(([id, score]) => [id, score * (0.5 + 0.5 * confidence.get(id)!)] as const)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, CANDIDATES);
    for (const { text_rank: _t, distance: _d, event_confidence: _c, ...memory } of timed) if (!byId.has(memory.id)) byId.set(memory.id, rankable(memory));
    ranked.forEach(([id], i) => add(id, i, "event_time", 1, `event time overlaps ${window.cue}`));
    eventCandidates = ranked.length;
  }

  const logicalIds = new Set<string>();
  let results: RecallResult["results"] = [];
  const depth = options.reranker ? Math.max(limit, options.rerankDepth ?? 30) : limit;
  for (const [id, { score, factors }] of [...fused].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))) {
    const memory = byId.get(id)!;
    if (mode !== "historical" && logicalIds.has(memory.logical_id)) continue;
    logicalIds.add(memory.logical_id);
    results.push({ memory, score, factors });
    if (results.length >= depth) break;
  }
  // The cross-encoder reads query and memory together, which first-stage ranking cannot.
  // Fused rank stays as a small prior so the reranker reorders rather than replaces evidence.
  let rerankUnavailable: string | null = null;
  if (options.reranker && results.length > 1) {
    try {
      const scores = await options.reranker.score(q, results.map((r) => r.memory.content.slice(0, 4000)));
      const order = scores.map((s, i) => ({ s, i })).sort((a, b) => b.s - a.s || a.i - b.i);
      const rerankRank = new Map(order.map(({ i }, rank) => [i, rank]));
      results = results.map((r, i) => {
        const contribution = 2 / (RRF_K + rerankRank.get(i)! + 1) + 0.5 / (RRF_K + i + 1);
        return { ...r, score: contribution, factors: [...r.factors, { name: "rerank", weight: 2, score: contribution,
          detail: `rank ${rerankRank.get(i)! + 1}, ${options.reranker!.model} score ${scores[i]!.toFixed(3)}` }] };
      }).sort((a, b) => b.score - a.score || a.memory.id.localeCompare(b.memory.id));
    } catch (error) {
      const status = error instanceof Error ? /\bHTTP [45]\d{2}\b/.exec(error.message)?.[0] : undefined;
      rerankUnavailable = status ? `rerank failed (${status})` : "rerank failed";
    }
  }
  results = results.slice(0, limit);
  if (options.trackAccess && results.length) {
    await db.query(
      `UPDATE memory_state SET access_count = access_count + 1, last_accessed_at = clock_timestamp()
        WHERE tenant_id = $1 AND logical_id = ANY($2::uuid[])`,
      [principal.tenantId, results.map((r) => r.memory.logical_id)],
    ).catch(() => undefined);
  }
  // A question relating several events needs evidence for each. Each event is retrieved on
  // its own and the rankings are interleaved, so no event is crowded out of the top results.
  const clauses = options.eventReasoning !== true ? [] : eventClauses(q).slice(0, 4);
  let merged = results.slice(0, limit);
  const sub = { ...options, eventReasoning: false, trackAccess: false };
  const extra: { label: string; results: RecallResult["results"] }[] = [];
  for (const clause of clauses) extra.push({ label: clause, results: (await recall(db, principal, agentId, clause, at, sub)).results });
  // Entity-linked evidence expansion: an event found inside the window often depends on an earlier
  // or later mention outside it ("which book did I finish a week ago" needs the session where the
  // book was started). Named things in the leading in-window results seed one more lexical lookup each.
  if (window && options.entityExpansion !== false) {
    const seeds = results.filter((r) => r.factors.some((f) => f.name === "event_time")).slice(0, 3);
    const entities = [...new Set(seeds.flatMap((r) => namedEntities(r.memory.content)))]
      .filter((e) => !q.toLowerCase().includes(e.toLowerCase())).slice(0, 3);
    for (const entity of entities) {
      const found = (await recall(db, principal, agentId, entity, at, { ...sub, embedder: null, limit: 5 })).results
        .filter((r) => r.memory.content.includes(entity));
      if (found.length) extra.push({ label: `entity ${entity}`, results: found });
    }
  }
  if (extra.length) {
    const lists = [merged, ...extra.map((e) => e.results)];
    const seen = new Set<string>();
    merged = [];
    for (let i = 0; merged.length < limit && lists.some((list) => i < list.length); i++) {
      for (const [n, list] of lists.entries()) {
        const entry = list[i];
        if (!entry || seen.has(entry.memory.logical_id) || merged.length >= limit) continue;
        seen.add(entry.memory.logical_id);
        merged.push(n === 0 ? entry : { ...entry, factors: [...entry.factors, { name: "event_clause", weight: 1, score: 0, detail: extra[n - 1]!.label }] });
      }
    }
  }
  return { mode: semantic.length ? "hybrid" : "lexical", vectorUnavailable, results: merged, temporal, approximate: usedApproximate,
    rerankUnavailable: options.reranker ? rerankUnavailable : undefined, events: { window, clauses, eventCandidates } };
}

/** Quoted titles and multi-word capitalised names, the strongest cross-session links in conversation text. */
export function namedEntities(content: string): string[] {
  const quoted = [...content.matchAll(/["\u201c']([A-Z][^"\u201d'\n]{2,60})["\u201d']/g)].map((m) => m[1]!.trim());
  const names = [...content.matchAll(/(?<![.!?]\s|^)\b([A-Z][a-z]+(?:\s+(?:of|the|and|de|&)?\s*[A-Z][a-z]+)+)\b/gm)].map((m) => m[1]!.trim());
  return [...new Set([...quoted, ...names])].filter((e) => e.split(/\s+/).length <= 8);
}

type RecallRow = MemoryVersion & { text_rank: number | null; distance: number | null };

/** ef_search and iterative scans are transaction-local settings, so the approximate query runs in its own transaction. */
async function withIterativeScan(db: Db, sql: string, params: unknown[]): Promise<RecallRow[]> {
  const client = await db.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL hnsw.ef_search = ${HNSW_EF_SEARCH}`);
    await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
    await client.query(`SET LOCAL hnsw.max_scan_tuples = ${HNSW_MAX_SCAN}`);
    const { rows } = await client.query<RecallRow>(sql, params);
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export const HNSW_EF_SEARCH = Number(process.env.AVRAXE_HNSW_EF_SEARCH ?? 200);
const HNSW_MAX_SCAN = Number(process.env.AVRAXE_HNSW_MAX_SCAN_TUPLES ?? 40000);

const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
export const vectorIndexName = (model: string, dimensions: number) =>
  `memory_hnsw_${createHash("sha256").update(`${model}:${dimensions}`).digest("hex").slice(0, 16)}`;
const indexCache = new Map<string, { checked: number; predicate: string | null }>();

/** The partial HNSW index for one embedding model, if it has been built and is valid. */
async function vectorIndex(db: Queryable, model: string, dimensions: number): Promise<{ predicate: string } | null> {
  const name = vectorIndexName(model, dimensions);
  const cached = indexCache.get(name);
  if (cached && Date.now() - cached.checked < 60_000) return cached.predicate ? { predicate: cached.predicate } : null;
  const { rows } = await db.query(
    `SELECT 1 FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.relname = $1 AND i.indisvalid`, [name]);
  const predicate = rows.length ? `embedding_model = ${literal(model)} AND embedding IS NOT NULL` : null;
  indexCache.set(name, { checked: Date.now(), predicate });
  return predicate ? { predicate } : null;
}

/**
 * Build the approximate index for an embedding model. An expression index is
 * needed because the column holds vectors of several models and dimensions.
 * Runs CONCURRENTLY, so writes continue; call it from operations, not requests.
 */
export async function ensureVectorIndex(db: Queryable | pg.Pool, model: string, dimensions: number,
  options: { m?: number; efConstruction?: number; maintenanceWorkMem?: string } = {}) {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 2000) throw new Error("HNSW supports 1 to 2000 dimensions");
  const name = vectorIndexName(model, dimensions);
  const memory = options.maintenanceWorkMem ?? "512MB";
  if (!/^\d{1,5}(kB|MB|GB)$/.test(memory)) throw new Error("Invalid maintenance_work_mem");
  // A build at production scale outlasts the pool's interactive statement timeout, so it runs on
  // its own session with the timeout lifted. CONCURRENTLY cannot run inside a transaction block.
  const client = "connect" in db && typeof db.connect === "function" ? await (db as pg.Pool).connect() : null;
  const q: Queryable = client ?? db;
  try {
    await q.query(`SET statement_timeout = 0; SET maintenance_work_mem = '${memory}'`);
    // A failed concurrent build leaves an INVALID index that IF NOT EXISTS would keep forever.
    const invalid = (await q.query<{ ok: boolean }>(
      "SELECT NOT i.indisvalid AS ok FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1", [name])).rows[0]?.ok;
    if (invalid) await q.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    await q.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON memory_versions
         USING hnsw ((embedding::vector(${dimensions})) vector_cosine_ops) WITH (m = ${options.m ?? 16}, ef_construction = ${options.efConstruction ?? 64})
         WHERE embedding_model = ${literal(model)} AND embedding IS NOT NULL`);
  } finally {
    if (client) {
      await client.query("RESET statement_timeout; RESET maintenance_work_mem").catch(() => undefined);
      client.release();
    } else {
      await q.query("RESET statement_timeout; RESET maintenance_work_mem").catch(() => undefined);
    }
  }
  indexCache.delete(name);
  return name;
}

const visibleWhere = `tenant_id = $1 AND fact_namespace IN ($1, $2) AND ${ACTIVE_MEMORY}
  AND (agent_id = $2 OR scope = 'organization')
  AND valid_from <= coalesce($3, statement_timestamp())
  AND (CASE WHEN $5::boolean THEN valid_to <= coalesce($3, statement_timestamp()) AND kind <> 'working'
       ELSE valid_to IS NULL OR valid_to > coalesce($3, statement_timestamp()) END)
  AND recorded_from <= coalesce($4, statement_timestamp())
  AND (recorded_to IS NULL OR recorded_to > coalesce($4, statement_timestamp()))
  AND ($11::text[] IS NULL OR kind::text = ANY($11::text[]))`;

/**
 * Embed versions that have no vector yet. Runs in the worker, never in the
 * request path, so an embedding outage can delay semantic recall but cannot
 * fail an observation. Returns how many rows were embedded.
 */
export async function backfillEmbeddings(db: Db, embedder: Embedder, batch = 32): Promise<number> {
  embedder = embedderSnapshot(embedder)!;
  const { rows } = await db.query<{ id: string; content: string; embedding_model: string | null }>(
    `SELECT id, content, embedding_model FROM memory_versions WHERE erased_at IS NULL
       AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $2) ORDER BY recorded_from LIMIT $1`,
    [batch, embedder.model],
  );
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map((r) => r.content));
  let written = 0;
  for (const [i, row] of rows.entries()) {
    const result = await db.query(
      "UPDATE memory_versions SET embedding = $1::vector, embedding_model = $2 WHERE id = $3 AND embedding_model IS NOT DISTINCT FROM $4 AND erased_at IS NULL",
      [toVectorLiteral(vectors[i]!), embedder.model, row.id, row.embedding_model],
    );
    written += result.rowCount ?? 0;
  }
  return written;
}

