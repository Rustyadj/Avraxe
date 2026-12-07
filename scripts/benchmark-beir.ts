import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createAgent } from "../src/agents/agents.ts";
import { recall } from "../src/memory/retrieval.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

type Document = { _id: string; title?: string; text: string };
const dir = process.env.AVRAXE_BEIR_DIR;
const sizes = (process.env.AVRAXE_BEIR_SIZES ?? "25000,100000,250000").split(",").map(Number);
if (!dir || sizes.some((n, i) => !Number.isSafeInteger(n) || n < 25_000 || n > 250_000 || (i > 0 && n <= sizes[i - 1]!))) {
  throw new Error("Set AVRAXE_BEIR_DIR to the extracted datasets and choose ascending sizes from 25000 to 250000");
}
const corpusDir = dir;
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

const { db, drop } = await testDatabase();
try {
  const { principal } = await tenant(db, "BEIR retrieval benchmark");
  const agent = await createAgent(db, principal, { name: "Benchmark agent", role: "benchmark" });
  const now = { validAt: null, knownAt: null };
  const batch: { content: string; source: string }[] = [];
  let count = 0;
  async function flush() {
    if (!batch.length) return;
    await db.query(
      `INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason,
                                    valid_from, recorded_from, recorded_by)
       SELECT id, id, $1, $2, left(content, 2000), source, 'BEIR fixture',
              statement_timestamp(), statement_timestamp(), $3
       FROM (SELECT gen_random_uuid() AS id, content, source
             FROM jsonb_to_recordset($4) AS f(content text, source text)) AS docs`,
      [principal.tenantId, agent.id, principal.principalId, JSON.stringify(batch)],
    );
    batch.length = 0;
  }
  const results: { memories: number; recallAt5: number; recallAt10: number; mrr: number; p50ms: number | undefined; p95ms: number | undefined }[] = [];
  for (const dataset of ["scifact", "trec-covid", "scidocs", "fiqa"]) {
    for await (const document of documents(dataset)) {
      const content = [document.title, document.text].filter(Boolean).join("\n");
      if (!content.trim()) continue;
      batch.push({ content, source: `${dataset}/${document._id}` });
      count++;
      if (batch.length === 500) await flush();
      if (count !== sizes[results.length]) continue;

      await flush();
      await db.query("VACUUM ANALYZE memory_versions");
      const measurements: { elapsed: number; recall5: number; recall10: number; rr: number }[] = [];
      // Batches of four model concurrent query traffic. No result caching or repeated timed runs.
      for (let offset = 0; offset < cases.length; offset += 4) {
        measurements.push(...await Promise.all(cases.slice(offset, offset + 4).map(async ({ query, relevant }) => {
          const start = performance.now();
          const result = await recall(db, principal, agent.id, query, now);
          const elapsed = performance.now() - start;
          const ranked = result.results.map(({ memory }) => memory.source);
          const first = ranked.findIndex((id) => relevant.has(id));
          return { elapsed, recall5: ranked.slice(0, 5).filter((id) => relevant.has(id)).length / relevant.size,
            recall10: ranked.filter((id) => relevant.has(id)).length / relevant.size, rr: first < 0 ? 0 : 1 / (first + 1) };
        })));
      }
      const mean = (key: "recall5" | "recall10" | "rr") => measurements.reduce((sum, row) => sum + row[key], 0) / measurements.length;
      const latencies = measurements.map(({ elapsed }) => elapsed).sort((a, b) => a - b);
      const result = { memories: count, recallAt5: mean("recall5"), recallAt10: mean("recall10"), mrr: mean("rr"),
        p50ms: latencies[Math.ceil(latencies.length * 0.5) - 1], p95ms: latencies[Math.ceil(latencies.length * 0.95) - 1] };
      results.push(result);
      console.error(JSON.stringify(result));
      if (results.length === sizes.length) break;
    }
    if (results.length === sizes.length) break;
  }
  if (results.length !== sizes.length) throw new Error(`Only found ${count} usable documents`);
  const versions = (await db.query("SELECT version() AS postgres, extversion AS vector FROM pg_extension WHERE extname = 'vector'")).rows[0];
  console.log(JSON.stringify({ revision: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
    workload: "BEIR SciFact test judgments; distractors in corpus order from TREC-COVID, SciDocs and FiQA",
    mode: "lexical", queries: cases.length, concurrency: 4, node: process.version, versions,
    host: { cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem() }, results }, null, 2));
} finally {
  await drop();
}
