import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFile, readFile } from "node:fs/promises";
import { backfillEventTimes } from "../src/cognition/event-times.ts";
import { answerMatches } from "./lib/answer-match.ts";
import { createAgent } from "../src/agents/agents.ts";
import { openAiCompatibleEmbedder, toVectorLiteral } from "../src/memory/embeddings.ts";
import { recall, type RetrievalProfile } from "../src/memory/retrieval.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

interface History {
  question_id: string;
  question_type: string;
  question: string;
  question_date: string;
  answer: string | number;
  answer_session_ids: string[];
  haystack_dates: string[];
  haystack_session_ids: string[];
  haystack_sessions: { role: string; content: string }[][];
}

const dataset = process.env.AVRAXE_LONGMEMEVAL_PATH;
const provider = process.env.AVRAXE_BEIR_EMBEDDING_URL;
if (!dataset || !provider) throw new Error("Provide AVRAXE_LONGMEMEVAL_PATH and the local embedding endpoint");
const model = process.env.AVRAXE_BEIR_EMBEDDING_MODEL ?? "minishlab/potion-base-8M";
const input = JSON.parse(await readFile(dataset, "utf8")) as History[];
const perTypeLimit = Number(process.env.AVRAXE_LONGMEMEVAL_PER_TYPE ?? 5);
if (!Number.isInteger(perTypeLimit) || perTypeLimit < 0 || perTypeLimit > 500) throw new Error("Invalid per-type limit");
const types = process.env.AVRAXE_LONGMEMEVAL_TYPES?.split(",");
// "baseline" disables event-time reasoning; "events" enables it. Both run on identical data.
const variants = (process.env.AVRAXE_LONGMEMEVAL_VARIANTS ?? "events").split(",");
if (variants.some((v) => v !== "baseline" && v !== "events")) throw new Error("AVRAXE_LONGMEMEVAL_VARIANTS takes baseline and/or events");
const counts = new Map<string, number>();
const cases = input.filter((sample) => {
  if (types && !types.includes(sample.question_type)) return false;
  const count = counts.get(sample.question_type) ?? 0;
  if ((perTypeLimit > 0 && count >= perTypeLimit) || !sample.answer_session_ids.length || sample.question_id.endsWith("_abs")) return false;
  counts.set(sample.question_type, count + 1);
  return true;
});
const fits = (record: string) => record.match(/^\d{4}\/\d{2}\/\d{2} \([a-z]{3}\) \d{2}:\d{2}$/i);
function instant(value: string) {
  if (!fits(value)) throw new Error("Unexpected LongMemEval timestamp format");
  return new Date(value.replaceAll("/", "-").replace(/ \([a-z]{3}\) /i, "T") + ":00Z");
}
function chunks(whole: string): string[] {
  // Keep full evidence in all windows, with overlap near chunk boundaries.
  return Array.from({ length: Math.max(1, Math.ceil((whole.length - 250) / 1750)) }, (_, i) =>
    whole.slice(i * 1750, i * 1750 + 2000)).filter((part) => part.trim().length > 0);
}

// Optional answer correctness, separate from evidence retrieval: an already-authenticated Claude Code
// client reads the top ten retrieved passages and answers; scoring is deterministic (normalized gold
// answer contained in the answer, numbers compared as values). AVRAXE_LONGMEMEVAL_READER=claude:<model>.
const reader = process.env.AVRAXE_LONGMEMEVAL_READER?.match(/^claude:([a-z0-9.-]+)$/)?.[1] ?? null;
const readerDir = mkdtempSync(join(tmpdir(), "avraxe-reader-"));
async function answer(question: string, asked: string, passages: string[]) {
  const prompt = `You are answering a question about the user's own chat history. Today is ${asked}. Use only the excerpts below; each starts with the date it was said. ` +
    `Reply with the answer only, as short as possible (a name, number, date, duration or short phrase). If the excerpts do not contain the answer, reply "unknown".\n\n` +
    passages.map((p, i) => `[${i + 1}] ${p}`).join("\n\n") + `\n\nQuestion: ${question}`;
  // An empty working directory and closed stdin: the reader sees only this prompt.
  const child = spawn("claude", ["--print", "--no-session-persistence", "--setting-sources", "", "--tools", "", "--model", reader!,
    "--output-format", "json", "--max-turns", "1", "--", prompt], { cwd: readerDir, stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
  let stdout = "";
  child.stdout.on("data", (b: Buffer) => { stdout += b; });
  await once(child, "close");
  const data = JSON.parse(stdout);
  if (data.is_error) throw new Error(`Reader failed: ${String(data.result).slice(0, 200)}`);
  return { text: String(data.result ?? "").trim(), costUsd: Number.isFinite(data.total_cost_usd) ? data.total_cost_usd as number : 0 };
}
const answers: { profile: string; type: string; correct: boolean; costUsd: number }[] = [];

const embedder = openAiCompatibleEmbedder({ url: provider, apiKey: "loopback-benchmark", model });
const profiles = (process.env.AVRAXE_LONGMEMEVAL_PROFILES ?? "lexical,balanced,dense").split(",")
  .flatMap((profile) => variants.map((variant) => `${profile}${variant === "events" ? "" : ":baseline"}`));
const { db, drop } = await testDatabase();
const results: { profile: string; type: string; recall: number; reciprocalRank: number; elapsed: number }[] = [];
let documents = 0;
try {
  const { principal } = await tenant(db, "LongMemEval");
  for (const sample of cases) {
    const agent = await createAgent(db, principal, { name: sample.question_id, role: "benchmark" });
    const passages = sample.haystack_sessions.flatMap((turns, idx) => {
      const session = sample.haystack_session_ids[idx]!;
      const date = instant(sample.haystack_dates[idx]!);
      return chunks(turns.map(({ role, content }) => role + ": " + content).join("\n"))
        .map((content) => ({ content, session, date }));
    });
    documents += passages.length;
    for (let i = 0; i < passages.length; i += 64) {
      const batch = passages.slice(i, i + 64);
      const vectors = await embedder.embed(batch.map(({ content }) => content));
      await db.query(
        `INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason,
                                       valid_from, recorded_from, recorded_by, embedding, embedding_model)
          SELECT id, id, $1, $2, content, session, 'Public LongMemEval history',
                 date, statement_timestamp(), $3, vector::vector, $5
            FROM (SELECT gen_random_uuid() AS id, content, session, date, vector
                    FROM jsonb_to_recordset($4) AS f(content text, session text, date timestamptz, vector text)) docs`,
        [principal.tenantId, agent.id, principal.principalId, JSON.stringify(batch.map((row, j) => ({
          ...row, vector: toVectorLiteral(vectors[j]!),
        }))), embedder.model],
      );
    }
    // Event-time extraction runs as it does in the worker, resolving relative phrases against each session's date.
    while ((await backfillEventTimes(db)) > 0);
    const gold = new Set(sample.answer_session_ids);
    for (const profile of profiles) {
      // A single query per profile with a separate embedder object includes uncached inference.
      const [base, variant] = profile.split(":");
      const queryEmbedder = base === "lexical" ? null : openAiCompatibleEmbedder({ url: provider, apiKey: "loopback-benchmark", model });
      const start = performance.now();
      const hit = await recall(db, principal, agent.id, sample.question,
        { validAt: instant(sample.question_date), knownAt: null },
        { embedder: queryEmbedder, profile: (base === "lexical" ? "balanced" : base) as RetrievalProfile,
          limit: 80, maxVectorDistance: 0.8, eventReasoning: variant !== "baseline" });
      const elapsed = performance.now() - start;
      if (queryEmbedder && hit.vectorUnavailable?.startsWith("query embedding failed")) throw new Error(hit.vectorUnavailable);
      const pool = new Set(hit.results.map(({ memory }) => memory.source));
      const sessions = [...pool].slice(0, 10);
      // Optional per-case diagnostics: is a missed gold session absent from the candidate pool, or ranked out of the top ten?
      if (process.env.AVRAXE_LONGMEMEVAL_CASES_OUT) {
        await appendFile(process.env.AVRAXE_LONGMEMEVAL_CASES_OUT, JSON.stringify({ id: sample.question_id, type: sample.question_type, profile,
          question: sample.question, gold: [...gold], top10: sessions.filter((id) => gold.has(id)).length, inPool: [...gold].filter((id) => pool.has(id)).length,
          window: hit.events?.window?.cue ?? null, clauses: hit.events?.clauses ?? [], eventCandidates: hit.events?.eventCandidates ?? 0 }) + "\n");
      }
      const position = sessions.findIndex((id) => gold.has(id));
      if (reader) {
        const top = hit.results.slice(0, 10).map(({ memory }) => `(${new Date(memory.valid_from).toISOString().slice(0, 10)}) ${memory.content.slice(0, 1500)}`);
        const reply = await answer(sample.question, sample.question_date, top);
        const correct = answerMatches(String(sample.answer), reply.text);
        answers.push({ profile, type: sample.question_type, correct, costUsd: reply.costUsd });
        if (process.env.AVRAXE_LONGMEMEVAL_CASES_OUT) {
          await appendFile(process.env.AVRAXE_LONGMEMEVAL_CASES_OUT + ".answers", JSON.stringify({ id: sample.question_id, profile, gold: sample.answer, reply: reply.text, correct }) + "\n");
        }
      }
      results.push({ profile, type: sample.question_type, elapsed,
        recall: sessions.filter((id) => gold.has(id)).length / gold.size,
        reciprocalRank: position < 0 ? 0 : 1 / (position + 1) });
    }
  }
  const summary = profiles.map((profile) => {
    const rows = results.filter((row) => row.profile === profile);
    const latencies = rows.map(({ elapsed }) => elapsed).sort((a, b) => a - b);
    const perType = Object.fromEntries([...counts].map(([type, n]) =>
      [type, rows.filter((row) => row.type === type).reduce((total, row) => total + row.recall, 0) / n]));
    const answered = answers.filter((a) => a.profile === profile);
    const answerCorrectness = answered.length ? { reader: `claude:${reader}`, scoring: "deterministic containment (scripts/lib/answer-match.ts), lower bound", n: answered.length,
      accuracy: answered.filter((a) => a.correct).length / answered.length, reportedCostUsd: answered.reduce((t, a) => t + a.costUsd, 0) } : undefined;
    return { profile, answerCorrectness, recallAt10: rows.reduce((total, row) => total + row.recall, 0) / rows.length,
      mrr: rows.reduce((total, row) => total + row.reciprocalRank, 0) / rows.length,
      p95ms: latencies[Math.ceil(latencies.length * 0.95) - 1], perTypeRecallAt10: perType };
  });
  console.log(JSON.stringify({ dataset: "LongMemEval-S, answerable cases in published order", perTypeLimit: perTypeLimit || null,
    candidatePassages: 80, casesPerType: Object.fromEntries(counts), cases: cases.length, documents, model, results: summary }, null, 2));
} finally {
  await drop();
}
