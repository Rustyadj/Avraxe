/**
 * Opt-in live check of governed cross-runtime knowledge sharing.
 *
 * Run only with installed, already-authenticated clients and a disposable
 * database (AVRAXE_TEST_DATABASE_URL). One native client records a coding
 * session through the agent-bound MCP gateway. The marker exists only in that
 * client's prompt. A second, different client must retrieve it through
 * recall and report it back as an observation. The database then checks
 * provenance independently: which principal submitted each item, its origin
 * trust, and that the reported text matches the first client's record.
 *
 *   node --experimental-strip-types scripts/evaluate-cross-runtime-memory.ts claude codex
 */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createAgent } from "../src/agents/agents.ts";
import { processIngestion } from "../src/cognition/ingestion.ts";
import { pumpEvents } from "../src/cognition/events.ts";
import { createApp } from "../src/http/app.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { invokeNative } from "../src/integrations/native-client.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const [writer, reader] = process.argv.slice(2);
const valid = (c?: string) => c === "claude" || c === "codex";
if (!valid(writer) || !valid(reader) || writer === reader) throw new Error("Name two different authorized clients: claude codex | codex claude");

const { db, drop } = await testDatabase();
const app = createApp({ db, registry: new RuntimeRegistry(), embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 0, log: () => {} });
app.listen(0, "127.0.0.1");
await once(app, "listening");
const address = app.address();
if (!address || typeof address === "string") throw new Error("Failed to start isolated app");
const origin = `http://127.0.0.1:${address.port}`;
const summary = (r: Awaited<ReturnType<typeof invokeNative>>) => ({ status: r.status, elapsedMs: r.elapsedMs, toolsObserved: r.toolsObserved,
  toolErrors: r.toolErrors, blocker: r.blocker, usage: r.usage, reportedCostUsd: r.reportedCostUsd });
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

try {
  const { principal } = await tenant(db, "Cross-runtime memory");
  const agent = await createAgent(db, principal, { name: "Shared engineer", role: "Software engineer" });
  // Two runtime credentials bound to the same agent identity: one per native client.
  const first = await createPrincipal(db, principal, { name: `${writer} session`, agentId: agent.id, role: "operator" });
  const second = await createPrincipal(db, principal, { name: `${reader} session`, agentId: agent.id, role: "operator" });
  const marker = "Saffron cache fix " + randomBytes(6).toString("hex");

  const wrote = await invokeNative(writer!, first.token, ["avraxe_memory_ingest"],
    "Use only the Avraxe MCP tool avraxe_memory_ingest. Record one coding session with sourceKind coding_session, sourceRef cross-runtime-1, " +
    `and payloadJson set to this exact JSON object string: ${JSON.stringify(JSON.stringify({ repository: "github.com/example/app", branch: "fix/cache",
      summary: `${marker}: invalidate the stale cache entry when the session token rotates`, testsPassed: true }))}. Then stop.`,
    ["avraxe_memory_ingest"], origin, cli);
  // The worker would do this on its 15 s tick; run it now so the second session sees promoted memory.
  while ((await pumpEvents(db)) === 200);
  while ((await processIngestion(db)) > 0);

  const read = await invokeNative(reader!, second.token, ["avraxe_memory_recall", "avraxe_memory_ingest"],
    "Use only Avraxe MCP tools. Call avraxe_memory_recall with the query 'stale cache session token coding session'. " +
    "Find the coding session about the stale cache. Its summary begins with a phrase of the form 'Saffron cache fix <hex>'. " +
    "Then call avraxe_memory_ingest with sourceKind agent_observation, sourceRef cross-runtime-2, and payloadJson set to a JSON object string " +
    "whose content field is exactly 'Recalled: ' followed by that full phrase including the hex. Then stop.",
    ["avraxe_memory_ingest"], origin, cli);
  while ((await pumpEvents(db)) === 200);
  while ((await processIngestion(db)) > 0);

  const items = (await db.query<{ source_ref: string; submitted_by: string; origin_trust: string; status: string; memory_ids: string[] }>(
    `SELECT source_ref, submitted_by, origin_trust, status, memory_ids FROM memory_ingestion
      WHERE tenant_id = $1 AND agent_id = $2 AND source_ref IN ('cross-runtime-1', 'cross-runtime-2') ORDER BY created_at`,
    [principal.tenantId, agent.id])).rows;
  const contentOf = async (ids: string[]) => (await db.query<{ content: string }>(
    "SELECT content FROM memory_versions WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [principal.tenantId, ids ?? []])).rows.map((r) => r.content);
  const recorded = items.find((i) => i.source_ref === "cross-runtime-1");
  const reported = items.find((i) => i.source_ref === "cross-runtime-2");
  const recordedText = recorded ? await contentOf(recorded.memory_ids) : [];
  const reportedText = reported ? await contentOf(reported.memory_ids) : [];
  const checks = {
    writerRecordedByItsOwnPrincipal: recorded?.submitted_by === first.principalId && recorded.status === "promoted",
    writerTextHasMarker: recordedText.some((t) => t.includes(marker)),
    readerReportedByItsOwnPrincipal: reported?.submitted_by === second.principalId && reported.status === "promoted",
    readerTextHasExactMarker: reportedText.some((t) => t.includes(marker)),
    neitherBecameInstruction: (await db.query("SELECT count(*)::int AS n FROM memory_versions WHERE tenant_id = $1 AND epistemic = 'instruction'",
      [principal.tenantId])).rows[0].n === 0,
    originTrust: items.map((i) => i.origin_trust),
  };
  const verified = Object.entries(checks).every(([k, v]) => k === "originTrust" || v === true);
  console.log(JSON.stringify({ writer, reader, verified, checks,
    writerRun: summary(wrote), readerRun: summary(read) }, null, 2));
  if (!verified) process.exitCode = 1;
} finally {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await drop();
}
