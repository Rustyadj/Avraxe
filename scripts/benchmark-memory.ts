import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createApp } from "../src/http/app.ts";
import { createAgent } from "../src/agents/agents.ts";
import { assembleContext } from "../src/lib/neural-engine/context-assembly.ts";
import { correct, observe } from "../src/memory/memory.ts";
import { backfillEmbeddings, recall } from "../src/memory/retrieval.ts";
import type { Embedder } from "../src/memory/embeddings.ts";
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
  for (let index = 0; index < 160; index++) {
    await observe(db, principal, agent.id, { content: `Daily archive reference entry ${index} recorded under general operations.`, source: "synthetic distractor" });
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
    for (let pass = -1; pass < 5; pass++) {
      for (const fixture of cases) {
        const started = performance.now();
        const result = await recall(db, principal, agent.id, fixture.query, now, { embedder: model });
        const elapsed = performance.now() - started;
        if (pass < 0) continue;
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
    fixtures: { retrievalQueries: cases.length, retrievalMemories: 184, timedPasses: 5, warmupPasses: 1 },
    retrieval: modes, contradiction: precision(contradictions), temporal: precision(temporal),
    crossSessionContinuity: precision(continuity),
  }, null, 2));
} finally {
  await drop();
}
