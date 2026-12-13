/** Synthetic, tenant-scoped temporal correctness and HNSW latency at release target sizes. */
import { createAgent } from "../src/agents/agents.ts";
import { ensureVectorIndex, recall } from "../src/memory/retrieval.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const { db, drop } = await testDatabase();
const settle = (numbers: number[], p: number) => numbers.sort((a, b) => a - b)[Math.ceil(numbers.length * p) - 1];
const owner = await tenant(db, "Scale evaluation");
const other = await tenant(db, "Isolation evaluation");
const agent = await createAgent(db, owner.principal, { name: "Temporal agent", role: "Evaluation" });
const second = await createAgent(db, other.principal, { name: "Isolated agent", role: "Evaluation" });
const model = "phase11-temporal-16";
const dimensions = 16;
const embedder = { model, async embed(values: string[]) {
  return values.map((query) => Array.from({ length: dimensions }, (_, axis) => Number(axis === Number(query.match(/\d+/)?.[0]))));
} };
const writeMarkers = `INSERT INTO memory_versions (logical_id,tenant_id,agent_id,content,source,reason,valid_from,valid_to,recorded_from,recorded_by,embedding,embedding_model)
  SELECT gen_random_uuid(), $1,$2, 'Temporal marker '||marker||' '||period,'marker-'||marker||'-'||period,'synthetic measurement',
    CASE period WHEN 'historical' THEN '2020-01-01'::timestamptz ELSE '2024-01-01'::timestamptz END,
    CASE period WHEN 'historical' THEN '2024-01-01'::timestamptz END,'2020-01-01',$3,
    ('['||array_to_string(ARRAY(SELECT CASE WHEN axis=marker THEN 1 ELSE 0 END FROM generate_series(0,15) axis),',')||']')::vector,$4
    FROM generate_series(0,15) marker CROSS JOIN (VALUES ('historical'),('current')) AS v(period)`;

try {
  await db.query("SET statement_timeout = 0");
  await db.query(writeMarkers, [owner.principal.tenantId,agent.id,owner.principal.principalId,model]);
  await db.query(writeMarkers, [other.principal.tenantId,second.id,other.principal.principalId,model]);
  let inserted = 32;
  for (const total of [25000, 100000, 250000]) {
    for (let start = inserted + 1; start <= total; start += 5000) await db.query(`INSERT INTO memory_versions (logical_id,tenant_id,agent_id,content,source,reason,valid_from,recorded_from,recorded_by,embedding,embedding_model)
      SELECT gen_random_uuid(),$1,$2,'Unrelated project record '||i,'distractor','synthetic measurement','2020-01-01','2020-01-01',$3,
      ('['||array_to_string(ARRAY(SELECT 1+(mod(i*13+axis*7,29)) FROM generate_series(0,15) axis),',')||']')::vector,$4
      FROM generate_series($5::int,$6::int) i`, [owner.principal.tenantId,agent.id,owner.principal.principalId,model,start,Math.min(start+4999,total)]);
    inserted = total;
    await ensureVectorIndex(db, model, dimensions);
    await db.query("VACUUM ANALYZE memory_versions");
    const times: number[] = [];
    let found = 0, leaks = 0;
    for (let pass = 0; pass < 3; pass++) {
      for (let marker = 0; marker < dimensions; marker++) {
        for (const period of ["historical", "current"]) {
          const before = performance.now();
          const result = await recall(db,owner.principal,agent.id,`Archive marker ${marker}`,
            { validAt: period === "historical" ? new Date("2022-01-01T00:00:00Z") : null, knownAt: null },
            { embedder, profile: "dense", limit: 5, maxVectorDistance: 0.30 });
          if (!pass) continue;
          times.push(performance.now()-before);
          if (result.results[0]?.memory.source === `marker-${marker}-${period}`) found++;
          leaks += result.results.filter((row) => row.memory.agent_id !== agent.id).length;
        }
      }
    }
    console.log(JSON.stringify({ memories:total, temporalTop1:found, queries:times.length, foreignRows:leaks,
      p50Ms:settle(times,.5), p95Ms:settle(times,.95) }));
    if (found !== times.length || leaks) process.exitCode = 1;
  }
} finally { await drop(); }
