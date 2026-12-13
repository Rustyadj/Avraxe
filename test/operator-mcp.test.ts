import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createAgent } from "../src/agents/agents.ts";
import { Worker } from "../src/execution/worker.ts";
import { createApp } from "../src/http/app.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { observe } from "../src/memory/memory.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { runNow } from "../src/cognition/worker.ts";
import { tenant, testDatabase } from "./helpers.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("native stdio MCP clients can reconnect to a verified operation with the same agent identity", async () => {
  const { db, drop } = await testDatabase();
  const registry = new RuntimeRegistry();
  const app = createApp({ db, registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 0, log: () => {} });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const connect = async (name: string, token: string) => {
    const client = new Client({ name, version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--experimental-strip-types", cli, "operator-mcp"],
      env: { AVRAXE_AGENT_TOKEN: token, AVRAXE_API_URL: origin },
    }));
    return client;
  };
  try {
    const owner = await tenant(db);
    const agent = await createAgent(db, owner.principal, { name: "Persistent operator", role: "Reader" });
    const credentials = await createPrincipal(db, owner.principal, { name: "External", role: "operator", agentId: agent.id });
    await observe(db, owner.principal, agent.id, { content: "The launch record is approved", source: "audit" });
    const a = await connect("first-session", credentials.token);
    let taskId: unknown;
    try {
      assert.deepEqual((await a.listTools()).tools.map(({ name }) => name),
        ["avraxe_capabilities", "avraxe_take_the_wheel", "avraxe_memory_recall", "avraxe_unfinished_operations",
          "avraxe_objective_inbox", "avraxe_objective_status", "avraxe_claim_objective", "avraxe_report_objective_failure", "avraxe_objective_progress",
          "avraxe_submit_objective_plan", "avraxe_awareness", "avraxe_memory_ingest", "avraxe_memory_archive",
          "avraxe_memory_provenance", "avraxe_propose_procedure", "avraxe_operation_status"]);
      const recall = await a.callTool({ name: "avraxe_memory_recall", arguments: { query: "launch record" } });
      assert.equal(recall.isError, undefined, JSON.stringify(recall));
      assert.match(JSON.stringify(recall.structuredContent), /The launch record is approved/);
      const result = await a.callTool({ name: "avraxe_take_the_wheel", arguments: {
        objective: "Check the launch record", capability: "memory.verify",
        parametersJson: JSON.stringify({ content: "The launch record is approved", source: "audit" }), idempotencyKey: "native-test",
      } });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      const task = result.structuredContent as { id: string; operation_stage: string };
      assert.equal(task.operation_stage, "RECEIVED");
      taskId = task.id;
      const pending = await a.callTool({ name: "avraxe_unfinished_operations", arguments: {} });
      assert.deepEqual((pending.structuredContent as { operations: { id: string }[] }).operations.map(({ id }) => id), [taskId]);
    } finally {
      await a.close();
    }

    const worker = new Worker({ db, registry, workerId: "native-test", log: () => {}, cognition: false });
    assert.equal(await worker.tick(), true);
    await worker.drain();

    const b = await connect("second-session", credentials.token);
    try {
      const result = await b.callTool({ name: "avraxe_operation_status", arguments: { taskId } });
      const details = result.structuredContent as { task: { operation_stage: string; agent_id: string }; evidence: { verifier: string } };
      assert.equal(details.task.operation_stage, "VERIFIED_COMPLETE");
      assert.equal(details.task.agent_id, agent.id);
      assert.equal(details.evidence.verifier, "authoritative-version-read");
      const pending = await b.callTool({ name: "avraxe_unfinished_operations", arguments: {} });
      assert.deepEqual(pending.structuredContent, { operations: [] });
      // Governed cross-runtime knowledge: one runtime records a coding session, another session retrieves it.
      const ingest = await b.callTool({ name: "avraxe_memory_ingest", arguments: { sourceKind: "coding_session", sourceRef: "run-1",
        payloadJson: JSON.stringify({ repository: "github.com/example/app", branch: "fix/cache", summary: "Fixed the stale cache invalidation bug", testsPassed: true }) } });
      assert.equal(ingest.isError, undefined, JSON.stringify(ingest));
      assert.equal((ingest.structuredContent as { originTrust: string }).originTrust, "agent");
      await runNow(db, owner.principal.tenantId, agent.id, "decay");
      const awareness = await b.callTool({ name: "avraxe_awareness", arguments: {} });
      assert.ok((awareness.structuredContent as { state: { counters: { verifications: number } } }).state.counters.verifications >= 1);
    } finally {
      await b.close();
    }
    const c = await connect("third-runtime", credentials.token);
    try {
      const found = await c.callTool({ name: "avraxe_memory_recall", arguments: { query: "stale cache invalidation" } });
      const top = (found.structuredContent as { results: { memory: { id: string; content: string } }[] }).results[0]!;
      assert.match(top.memory.content, /Coding session on github\.com\/example\/app@fix\/cache/);
      const origin = await c.callTool({ name: "avraxe_memory_provenance", arguments: { memoryId: top.memory.id } });
      assert.equal((origin.structuredContent as { ingestion: { source_kind: string }[] }).ingestion[0]?.source_kind, "coding_session");
    } finally {
      await c.close();
    }
    const wide = await connect("unbound-session", owner.token);
    try {
      const denied = await wide.callTool({ name: "avraxe_operation_status", arguments: { taskId } });
      assert.equal(denied.isError, true);
      assert.match(JSON.stringify(denied.content), /AGENT_TOKEN_REQUIRED/);
    } finally {
      await wide.close();
    }
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await drop();
  }
});
