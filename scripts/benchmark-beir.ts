import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createAgent } from "../src/agents/agents.ts";
import { openAiCompatibleEmbedder, toVectorLiteral } from "../src/memory/embeddings.ts";
import { httpReranker } from "../src/memory/rerank.ts";
import { ensureVectorIndex, HNSW_EF_SEARCH, recall, type RetrievalProfile } from "../src/memory/retrieval.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

type Document = { _id: string; title?: string; text: string };
const dir = process.env.AVRAXE_BEIR_DIR;
const vectorsPath = process.env.AVRAXE_BEIR_VECTORS;
const url = process.env.AVRAXE_BEIR_EMBEDDING_URL;
const profiles = (process.env.AVRAXE_BEIR_PROFILES ?? (vectorsPath ? "lexical,balanced,semantic-first,dense" : "lexical")).split(",");
if (profiles.some((profile) => !["lexical", "balanced", "semantic-first", "dense"].includes(profile)) ||
  (profiles.some((profile) => profile !== "lexical") && (!url || !vectorsPath)) || Boolean(url) !== Boolean(vectorsPath)) {
  throw new Error("Provide a vector file and a matching embedding URL for semantic profiles");
}
const model = process.env.AVRAXE_BEIR_EMBEDDING_MODEL ?? "BAAI/bge-small-en-v1.5";
const vectorD = Number(process.env.AVRAXE_BEIR_VECTOR_DIMENSIONS ?? 384);
const prefix = process.env.AVRAXE_BEIR_QUERY_PREFIX ?? "Represent this sentence for searching relevant passages: ";
if (!Number.isSafeInteger(vectorD) || vectorD < 1 || vectorD > 16000) throw new Error("Invalid vector dimensions");
// Optional second stage: a loopback /v1/rerank endpoint (scripts/beir-local-encoder.py --rerank-model).
const rerankUrl = process.env.AVRAXE_BEIR_RERANK_URL;
const rerankModel = process.env.AVRAXE_BEIR_RERANK_MODEL ?? "Xenova/ms-marco-MiniLM-L-6-v2";
const rerankDepth = Number(process.env.AVRAXE_BEIR_RERANK_DEPTH ?? 30);
const reranker = rerankUrl ? httpReranker({ url: rerankUrl, model: rerankModel, apiKey: "loopback-benchmark", timeoutMs: 30_000 }) : null;
// "exact" scans the scoped candidates; "hnsw" builds the partial expression index and uses it.
const indexModes = (process.env.AVRAXE_BEIR_INDEX ?? "exact").split(",");
if (indexModes.some((mode) => mode !== "exact" && mode !== "hnsw")) throw new Error("AVRAXE_BEIR_INDEX takes exact and/or hnsw");
const sizes = (process.env.AVRAXE_BEIR_SIZES ?? "25000,100000,250000").split(",").map(Number);
if (!dir || sizes.some((n, i) => !Number.isSafeInteger(n) || n < 5_183 || n > 250_000 || (i > 0 && n <= sizes[i - 1]!))) {
  throw new Error("Set AVRAXE_BEIR_DIR to the extracted datasets and choose ascending sizes from 5183 to 250000");
}
const corpusDir = dir;
async function* vectors(file: string) {
  const input = createReadStream(file);
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (line.trim()) yield JSON.parse(line) as { source: string; vector: number[] };
    }
  } finally {
    input.destroy();
  }
}
async function* documents(dataset: string, file = "corpus.jsonl") {
  const input = createReadStream(join(corpusDir, dataset, file));
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (line.trim()) yield JSON.parse(line) as Document;
    }
  } finally {
    input.destroy();
  }
}

const judgments = new Map<string, Set<string>>();
for (const row of (await readFile(join(corpusDir, "scifact/qrels/test.tsv"), "utf8")).trim().split(/\r?\n/).slice(1)) {
  const [qid, docid, relevance] = row.split("\t");
  if (!qid || !docid || Number(relevance) <= 0) continue;
  const relevant = judgments.get(qid) ?? new Set<string>();
  relevant.add(`scifact/${docid}`);
  judgments.set(qid, relevant);
}
const cases = [];
for await (const query of documents("scifact", "queries.jsonl")) {
  const relevant = judgments.get(query._id);
  if (relevant) cases.push({ query: query.text, relevant });
}
if (cases.length !== 300) throw new Error(`Expected all 300 held-out SciFact queries, found ${cases.length}`);

const embeddingRows = vectorsPath ? vectors(vectorsPath) : null;
const { db, url: databaseUrl, drop } = await testDatabase();
try {
  const { principal } = await tenant(db, "BEIR retrieval benchmark");
  const agent = await createAgent(db, principal, { name: "Benchmark agent", role: "benchmark" });
  const now = { validAt: null, knownAt: null };
  const batch: { content: string; source: string; vector: string | null }[] = [];
  let count = 0;
  async function flush() {
    if (!batch.length) return;
    await db.query(
      `INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason,
                                    valid_from, recorded_from, recorded_by, embedding, embedding_model)
       SELECT id, id, $1, $2, left(content, 2000), source, 'BEIR fixture',
              statement_timestamp(), statement_timestamp(), $3, vector::vector,
              CASE WHEN vector IS NOT NULL THEN $5 END
       FROM (SELECT md5(source)::uuid AS id, content, source, vector
             FROM jsonb_to_recordset($4) AS f(content text, source text, vector text)) AS docs`,
      [principal.tenantId, agent.id, principal.principalId, JSON.stringify(batch), model],
    );
    batch.length = 0;
  }
  const results: { profile: string; index: string; memories: number; recallAt5: number; recallAt10: number; mrr: number; p50ms: number | undefined; p95ms: number | undefined }[] = [];
  let scale = 0;
  for (const dataset of ["scifact", "trec-covid", "scidocs", "fiqa"]) {
    for await (const document of documents(dataset)) {
      const content = [document.title, document.text].filter(Boolean).join("\n");
      if (!content.trim()) continue;
      const source = `${dataset}/${document._id}`;
      const row = embeddingRows ? (await embeddingRows.next()).value : undefined;
      if (embeddingRows && (!row || row.source !== source || row.vector.length !== vectorD ||
        !row.vector.every((value: unknown) => typeof value === "number" && Number.isFinite(value)))) {
        throw new Error(`Missing or invalid vector for ${source}`);
      }
      batch.push({ content, source, vector: row ? toVectorLiteral(row.vector) : null });
      count++;
      if (batch.length === 500) await flush();
      if (count !== sizes[scale]) continue;

      await flush();
      await db.query("VACUUM ANALYZE memory_versions");
      for (const indexMode of indexModes) {
      let indexBuildMs: number | null = null;
      if (indexMode === "hnsw") {
        const started = performance.now();
        await ensureVectorIndex(db, model, vectorD);
        indexBuildMs = Math.round(performance.now() - started);
        await db.query("ANALYZE memory_versions");
      }
      for (const profile of profiles) {
        if (indexMode === "hnsw" && profile === "lexical") continue;
        const embedder = profile === "lexical" ? null : openAiCompatibleEmbedder({
          url: url!, model, apiKey: "loopback-benchmark",
          queryPrefix: prefix,
        });
        const measurements: { elapsed: number; recall5: number; recall10: number; rr: number; semantic: boolean }[] = [];
        // Batches of four model concurrent query traffic. No result caching or repeated timed runs.
        for (let offset = 0; offset < cases.length; offset += 4) {
          measurements.push(...await Promise.all(cases.slice(offset, offset + 4).map(async ({ query, relevant }) => {
            const start = performance.now();
            const result = await recall(db, principal, agent.id, query, now, {
              profile: profile === "lexical" ? "balanced" : profile as RetrievalProfile, embedder, maxVectorDistance: 0.8,
              approximate: indexMode === "hnsw", reranker: profile === "lexical" ? null : reranker, rerankDepth,
            });
            if (result.rerankUnavailable) throw new Error(result.rerankUnavailable);
            if (embedder && result.vectorUnavailable?.startsWith("query embedding failed")) throw new Error(result.vectorUnavailable);
            const elapsed = performance.now() - start;
            const ranked = result.results.map(({ memory }) => memory.source);
            const first = ranked.findIndex((id) => relevant.has(id));
            return { elapsed, semantic: result.mode === "hybrid", recall5: ranked.slice(0, 5).filter((id) => relevant.has(id)).length / relevant.size,
              recall10: ranked.filter((id) => relevant.has(id)).length / relevant.size, rr: first < 0 ? 0 : 1 / (first + 1) };
          })));
        }
        const mean = (key: "recall5" | "recall10" | "rr") => measurements.reduce((sum, row) => sum + row[key], 0) / measurements.length;
        const latencies = measurements.map(({ elapsed }) => elapsed).sort((a, b) => a - b);
        const result = { profile, index: indexMode, ...(indexMode === "hnsw" ? { efSearch: HNSW_EF_SEARCH, indexBuildMs } : {}),
          ...(reranker && profile !== "lexical" ? { reranker: rerankModel, rerankDepth } : {}), memories: count, semanticQueries: measurements.filter((row) => row.semantic).length, recallAt5: mean("recall5"), recallAt10: mean("recall10"), mrr: mean("rr"),
          p50ms: latencies[Math.ceil(latencies.length * 0.5) - 1], p95ms: latencies[Math.ceil(latencies.length * 0.95) - 1] };
        results.push(result);
        console.error(JSON.stringify(result));
      }
      }
      if (++scale === sizes.length) break;
    }
    if (scale === sizes.length) break;
  }
  if (scale !== sizes.length) throw new Error(`Only found ${count} usable documents`);
  const versions = (await db.query("SELECT version() AS postgres, extversion AS vector FROM pg_extension WHERE extname = 'vector'")).rows[0];
  console.log(JSON.stringify({ revision: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
    workload: "BEIR SciFact test judgments; distractors in corpus order from TREC-COVID, SciDocs and FiQA",
    embeddingModel: vectorsPath ? model : null, queries: cases.length, concurrency: 4, node: process.version, versions,
    host: { cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem() }, results }, null, 2));
} finally {
  await embeddingRows?.return(undefined);
  // AVRAXE_BEIR_KEEP_DATABASE=1 keeps the loaded database for query-plan analysis; drop it afterwards.
  if (process.env.AVRAXE_BEIR_KEEP_DATABASE === "1") { console.error(`kept database ${new URL(databaseUrl).pathname.slice(1)}`); await db.end(); }
  else await drop();
}
