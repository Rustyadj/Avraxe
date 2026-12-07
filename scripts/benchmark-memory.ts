import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createApp } from "../src/http/app.ts";
import { createAgent } from "../src/agents/agents.ts";
import { assembleContext } from "../src/lib/neural-engine/context-assembly.ts";
import { correct, observe } from "../src/memory/memory.ts";
import { backfillEmbeddings, recall } from "../src/memory/retrieval.ts";
import { toVectorLiteral, type Embedder } from "../src/memory/embeddings.ts";
import { testDatabase, tenant } from "../test/helpers.ts";
import { fakeRuntime } from "../test/fake-runtime.ts";

const topics = [
  ["automobile", "car", "garage"], ["invoice", "bill", "ledger"], ["orchard", "fruit", "harvest"],
  ["medication", "medicine", "pharmacy"], ["examination", "test", "school"],
  ["aircraft", "plane", "hangar"], ["bicycle", "bike", "rack"], ["authorization", "permit", "office"],
  ["temperature", "heat", "sensor"], ["luggage", "baggage", "terminal"], ["reservoir", "tank", "water"],
  ["journey", "trip", "itinerary"],
] as const;
const embedder: Embedder = {
  model: "synthetic-concepts-v1",
  async embed(texts) {
    return texts.map((text) => {
      const words = new Set(text.toLowerCase().match(/[a-z]+/g));
      const axes = topics.map(([a, b, c]) => Number(words.has(a)) + Number(words.has(b)) + Number(words.has(c)));
      return [...axes, axes.some(Boolean) ? 0.01 : 1];
    });
  },
};
function integerOption(name: string, fallback: number, maximum: number) {
  const value = process.env[name] === undefined ? fallback : Number(process.env[name]);
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`${name} must be from 1 to ${maximum}`);
  return value;
}

const distractors = integerOption("AVRAXE_BENCH_DISTRACTORS", 160, 100_000);
const passes = integerOption("AVRAXE_BENCH_PASSES", 5, 20);
const concurrency = integerOption("AVRAXE_BENCH_CONCURRENCY", 1, 16);
const workload = process.env.AVRAXE_BENCH_PROFILE ?? "concept";
if (workload !== "concept" && workload !== "operational") throw new Error("AVRAXE_BENCH_PROFILE must be concept or operational");
const teams = ["billing", "dispatch", "support", "identity", "backup", "platform", "release", "inventory"];
const notes = [
  "Incident review recorded a transient timeout and confirmed successful rollback after the retry window.",
  "Runbook checkpoint recorded the expected endpoint, database migration, and verification checklist.",
  "The team marked the request blocked pending approval and assigned review to the next shift.",
  "A workstation audit observed a queue delay, safe recovery, and a normal readback after restart.",
  "The service owner updated the retention policy and asked for a second review of the evidence.",
  "A prior workflow attached logs and reported inconsistent status after the first execution.",
  "An operator found the authoritative record and verified the transition using a separate check.",
  "The handoff preserved the unresolved goal, last decision, and evidence needed to continue.",
];

const now = { validAt: null, knownAt: null };
const fixed = (date: string) => new Date(date + "T00:00:00Z");
const average = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
const rounded = (value: number) => Number(value.toFixed(4));
const precision = (hits: boolean[]) => ({ passed: hits.filter(Boolean).length, cases: hits.length, accuracy: average(hits.map(Number)) });

const { db, drop } = await testDatabase();
try {
  const { principal, token } = await tenant(db, "Synthetic benchmark");
  const agent = await createAgent(db, principal, { name: "Benchmark agent", role: "benchmark" });
  const root = `/api/agents/${agent.id}`;
  const cases: { query: string; ids: string[] }[] = [];
  for (const [term, synonym, context] of topics) {
    const records = await Promise.all([
      observe(db, principal, agent.id, { content: `The ${term} reference is in the ${context} index.`, source: "synthetic reference" }),
      observe(db, principal, agent.id, { content: `Archive confirmed a ${synonym} entry with code cobalt.`, source: "synthetic archive" }),
    ]);
    for (const query of [`${term} ${context} index`, `${synonym} entry code`, `${term} ${synonym} reference`]) {
      cases.push({ query, ids: records.map((record) => record.id) });
    }
  }
  // Batch-scale fixtures keep test setup from being dominated by per-row
  // logging. The small profile keeps the original observation path.
  if (workload === "concept" && distractors === 160) {
    for (let index = 0; index < distractors; index++) {
      await observe(db, principal, agent.id, { content: `Daily archive reference entry ${index} recorded under general operations.`, source: "synthetic distractor" });
    }
  } else {
    for (let offset = 0; offset < distractors; offset += 500) {
      const documents = Array.from({ length: Math.min(500, distractors - offset) }, (_, i) => {
        const index = offset + i;
        const topic = topics[index % topics.length]![index % 3];
        const team = teams[index % teams.length]!;
        const note = notes[Math.floor(index / teams.length) % notes.length]!;
        return workload === "concept" ? `Daily archive reference entry ${index} recorded under general operations.`
          : `Case OPS-${100_000 + index} for ${team}. ${note} The ${topic} label appears in the routing index; track follow-up against this case.`;
      });
      const vectors = await embedder.embed(documents);
      await db.query(
        `INSERT INTO memory_versions (id, logical_id, tenant_id, agent_id, content, source, reason,
           valid_from, recorded_from, recorded_by, embedding, embedding_model)
         SELECT id, id, $1, $2, content, 'synthetic operations fixture', 'Fixture',
                statement_timestamp(), statement_timestamp(), $3, embedding::vector, $4
           FROM (
             SELECT gen_random_uuid() AS id, content, embedding FROM jsonb_to_recordset($5) AS f(content text, embedding text)
           ) records`,
        [principal.tenantId, agent.id, principal.principalId, embedder.model, JSON.stringify(documents.map((content, i) => ({
          content, embedding: toVectorLiteral(vectors[i]!),
        })))],
      );
    }
  }
  while (await backfillEmbeddings(db, embedder, 100)) { /* drain synthetic embeddings */ }

  const modes = [];
  for (const model of [null, embedder]) {
    const latency: number[] = [];
    const recall5: number[] = [];
    const recall10: number[] = [];
    const rr: number[] = [];
    let contextHits = 0;
    let contextTokens = 0;
    let overBudget = 0;
    const budget = 160;
    for (let pass = -1; pass < passes; pass++) {
      for (let offset = 0; offset < cases.length; offset += concurrency) {
        const measurements = await Promise.all(cases.slice(offset, offset + concurrency).map(async (fixture) => {
          const started = performance.now();
          const result = await recall(db, principal, agent.id, fixture.query, now, { embedder: model });
          return { fixture, result, elapsed: performance.now() - started };
        }));
        if (pass < 0) continue;
        for (const { fixture, result, elapsed } of measurements) {
          latency.push(elapsed);
          if (pass > 0) continue;
          const ids = result.results.map((item) => item.memory.id);
          const correct = (id: string) => fixture.ids.includes(id);
          const first = ids.findIndex(correct);
          recall5.push(ids.slice(0, 5).filter(correct).length / fixture.ids.length);
          recall10.push(ids.filter(correct).length / fixture.ids.length);
          rr.push(first < 0 ? 0 : 1 / (first + 1));
          const context = assembleContext({ memories: result.results.map(({ memory }) => ({
            id: memory.id, content: memory.content, source: memory.source, scope: memory.scope, validFrom: memory.valid_from,
          })) }, { tokenBudget: budget });
          contextHits += context.injected.filter(({ memoryId }) => correct(memoryId)).length;
          contextTokens += context.estimatedTokens;
          overBudget += Number(context.estimatedTokens > budget);
        }
      }
    }
    latency.sort((a, b) => a - b);
    modes.push({
      mode: model ? "hybrid (synthetic embeddings)" : "lexical",
      recallAt5: rounded(average(recall5)), recallAt10: rounded(average(recall10)), meanReciprocalRank: rounded(average(rr)),
      latencyMs: { p50: rounded(latency[Math.ceil(latency.length * 0.5) - 1]!), p95: rounded(latency[Math.ceil(latency.length * 0.95) - 1]!) },
      context: { budget, overBudget, relevantPer100EstimatedTokens: rounded(contextHits * 100 / contextTokens),
        meanEstimatedTokens: rounded(contextTokens / cases.length) },
    });
  }

  const temporal: boolean[] = [];
  const knownChange = fixed("2025-02-01");
  for (const [index, [term]] of topics.entries()) {
    const label = `Chronicle ${term} record domain ${index}`;
    const original = await observe(db, principal, agent.id, { content: `${label} version violet`, source: "fixture", validFrom: fixed("2025-01-01").toISOString() });
    const next = await correct(db, principal, agent.id, original.id, { content: `${label} version amber`, source: "fixture", reason: "effective change", validFrom: knownChange.toISOString() });
    for (const [validAt, knownAt, version] of [
      [fixed("2025-03-01"), original.recorded_from, "violet"],
      [fixed("2025-01-15"), next.recorded_from, "violet"],
      [fixed("2025-03-01"), next.recorded_from, "amber"],
    ] as const) {
      const result = await recall(db, principal, agent.id, label, { validAt, knownAt });
      const related = result.results.filter((hit) => hit.memory.logical_id === original.logical_id);
      temporal.push(related.length === 1 && related[0]!.memory.content.endsWith(version));
    }
  }

  const { registry } = fakeRuntime();
  async function httpSession(check: (request: (route: string, body?: object) => Promise<Response>) => Promise<void>) {
    const server = createApp({ db, registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 0, log: () => {} });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing socket");
    try {
      await check((route, body) => fetch(`http://127.0.0.1:${addr.port}${root}${route}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }));
    } finally {
      await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
    }
  }

  const contradictions: boolean[] = [];
  const continuityWrites: boolean[] = [];
  const continuity: boolean[] = [];
  await httpSession(async (request) => {
    for (const [index, [term]] of topics.entries()) {
      const factKey = `benchmark.facts.${term}`;
      const first = await request("/memory", { factKey, content: "Original value", source: "benchmark" });
      if (first.status !== 201) throw new Error(`Observation failed (${first.status})`);
      await first.json();
      for (const [content, isConflict] of [["Original value", false], ["Different value", true]] as const) {
        const response = await request("/memory", { factKey, content, source: "benchmark" });
        const payload = await response.json();
        contradictions.push(isConflict ? response.status === 409 && payload.code === "MEMORY_CONTRADICTION" : response.ok);
      }
      const checkpoint = await request(`/threads/benchmark-${index}`, {
        expectedRevision: 0, goal: `Follow up on ${term}`, nextAction: `Verify ${term} record`,
      });
      const payload = await checkpoint.json();
      continuityWrites.push(checkpoint.ok && payload.revision === 1);
    }
  });
  await httpSession(async (request) => {
    for (const [index, [term]] of topics.entries()) {
      const response = await request(`/threads/benchmark-${index}`);
      const payload = await response.json();
      continuity.push(continuityWrites[index] === true && response.ok && payload.revision === 1 &&
        payload.goal === `Follow up on ${term}` && payload.next_action === `Verify ${term} record`);
    }
  });
  console.log(JSON.stringify({
    revision: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
    fixtures: { retrievalQueries: cases.length, retrievalMemories: distractors + topics.length * 2, timedPasses: passes, warmupPasses: 1, concurrency, profile: workload },
    retrieval: modes, contradiction: precision(contradictions), temporal: precision(temporal),
    crossSessionContinuity: precision(continuity),
  }, null, 2));
} finally {
  await drop();
}
