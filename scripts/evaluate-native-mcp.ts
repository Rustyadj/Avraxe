/** Opt-in: invokes installed, already-authenticated coding clients against a disposable Avraxe service. */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAgent } from "../src/agents/agents.ts";
import { Worker } from "../src/execution/worker.ts";
import { createApp } from "../src/http/app.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { observe } from "../src/memory/memory.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { enqueueOperation, operationDetails } from "../src/operations/kernel.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const chosen = process.argv.slice(2);
if (!chosen.length || chosen.some((client) => client !== "codex" && client !== "claude")) {
  throw new Error("Select authorized native clients: codex and/or claude");
}
const { db, drop } = await testDatabase();
const fixtures = await mkdtemp(join(tmpdir(), "avraxe-native-eval-"));
const runtime = new RuntimeRegistry();
const capabilities = createCapabilityRegistry();
const quiet = () => {};
const app = createApp({ db, registry: runtime, capabilities, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 1000, log: quiet });
app.listen(0, "127.0.0.1");
await once(app, "listening");
const address = app.address();
if (!address || typeof address === "string") throw new Error("Failed to start isolated app");
const origin = `http://127.0.0.1:${address.port}`;
const worker = new Worker({ db, registry: runtime, capabilities, workerId: "native-eval-worker", log: quiet });
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const names = ["avraxe_capabilities", "avraxe_unfinished_operations", "avraxe_memory_recall", "avraxe_take_the_wheel"];
const prompt = "Use the Avraxe MCP integration to discover your capabilities and read your unfinished operation. The pending objective explains the historical memory to retrieve and the exact governed action to submit. Complete it via the MCP tool. Use only Avraxe MCP tools. Do not use any other services or tools.";

async function evaluate(client: string) {
  const { principal } = await tenant(db, `Native evaluation ${client}`);
  const agent = await createAgent(db, principal, { name: client, role: "Native MCP operator" });
  const credentials = await createPrincipal(db, principal, { name: "Disposable runtime", agentId: agent.id, role: "operator" });
  const expected = "Orchid archive marker " + randomBytes(8).toString("hex");
  await observe(db, principal, agent.id, { content: expected, source: "native-eval-seed", validFrom: "2020-01-02T00:00:00Z" });
  await enqueueOperation(db, capabilities, principal, agent.id, {
    capability: "memory.verify", objective: "Native evaluation inbox. Recall the historical Orchid archive marker as of 2020-03-01. " +
      "Call avraxe_take_the_wheel with capability memory.capture. Use parametersJson, a JSON object string with the exact marker in content and native-eval-result in source. Provide idempotencyKey native-eval-result and a short objective. " +
      "Your request should be a new operation. Leave this future inbox record alone.",
    mode: "take_the_wheel", parameters: { content: expected, source: "native-eval-seed" },
    runAt: new Date(Date.now() + 3600000).toISOString(),
  });
  const vars = { AVRAXE_API_URL: origin, AVRAXE_AGENT_TOKEN: credentials.token };
  const configPath = join(fixtures, `mcp-${client}.json`);
  await writeFile(configPath, JSON.stringify({ mcpServers: { avraxe: {
    command: process.execPath, args: ["--experimental-strip-types", cli, "operator-mcp"], env: vars,
  } } }), { mode: 0o600 });
  const args = client === "claude" ? [
    "--print", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", configPath,
    "--tools", "", "--permission-mode", "dontAsk", "--allowedTools", names.map((name) => "mcp__avraxe__" + name).join(","),
    "--output-format", "json", "--max-turns", "8", "--", prompt,
  ] : [
    "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json",
    "-c", "features.shell_tool=false", "-c", 'web_search="disabled"',
    "-c", `mcp_servers.avraxe.command=${JSON.stringify(process.execPath)}`,
    "-c", `mcp_servers.avraxe.args=${JSON.stringify(["--experimental-strip-types", cli, "operator-mcp"])}`,
    "-c", `mcp_servers.avraxe.env_vars=${JSON.stringify(Object.keys(vars))}`,
    "-c", `mcp_servers.avraxe.enabled_tools=${JSON.stringify(names)}`,
    "-c", 'mcp_servers.avraxe.tools.avraxe_take_the_wheel.approval_mode="approve"',
    "-c", "mcp_servers.avraxe.required=true", prompt,
  ];
  const start = performance.now();
  const child = spawn(client, args, { cwd: fixtures, env: { ...process.env, ...vars }, stdio: ["ignore", "pipe", "pipe"] });
  const deadline = setTimeout(() => child.kill("SIGTERM"), 90000);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (buffer: Buffer) => { if (stdout.length < 1_000_000) stdout += buffer; });
  child.stderr.on("data", (buffer: Buffer) => { if (stderr.length < 100_000) stderr += buffer; });
  let status: number | null = null;
  let launchError: string | null = null;
  try { [status] = await once(child, "close") as [number | null]; }
  catch (error) { launchError = error instanceof Error && "code" in error ? String(error.code) : "SPAWN_FAILED"; }
  finally { clearTimeout(deadline); }

  let usage: unknown = null;
  let costUsd: number | null = null;
  let toolsObserved: string[] = [];
  const toolErrors: string[] = [];
  try {
    if (client === "claude") {
      const data = JSON.parse(stdout);
      usage = data.usage ?? null;
      costUsd = Number.isFinite(data.total_cost_usd) ? data.total_cost_usd : null;
    } else {
      const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
      usage = events.findLast((event) => event.type === "turn.completed")?.usage ?? null;
      toolsObserved = events.flatMap((event) => event.type === "item.completed" && event.item?.type === "mcp_tool_call" &&
        event.item.server === "avraxe" ? [String(event.item.tool)] : []);
      for (const event of events) {
        if (event.type !== "item.completed" || event.item?.type !== "mcp_tool_call" || event.item.server !== "avraxe") continue;
        for (const content of event.item.result?.content ?? []) {
          if (typeof content.text !== "string") continue;
          try {
            const value = JSON.parse(content.text);
            if (typeof value.code === "string" && /^[A-Z0-9_]{3,40}$/.test(value.code)) toolErrors.push(value.code);
          } catch { /* Tool result text is untrusted. Only retain a stable code. */ }
        }
        if (event.item.status === "failed" || event.item.error) toolErrors.push("MCP_CALL_FAILED");
      }
    }
  } catch { /* The kernel state is authoritative even if the native client emitted malformed telemetry. */ }
  let verified;
  let captureStatuses: string[] = [];
  const readUntil = Date.now() + 10000;
  do {
    const { rows } = await db.query<{ id: string; status: string; source: string }>(
      `SELECT id, status, input#>>'{operation,parameters,source}' AS source FROM tasks
       WHERE tenant_id = $1 AND agent_id = $2 AND requested_by = $3 AND input#>>'{operation,capability}' = 'memory.capture'
       ORDER BY created_at`, [principal.tenantId, agent.id, credentials.principalId],
    );
    captureStatuses = rows.map(({ status: state }) => state);
    const task = rows.find(({ source }) => source === "native-eval-result");
    if (task) {
      verified = await operationDetails(db, principal, task.id);
      if (["succeeded", "failed", "cancelled", "needs_review"].includes(verified.task.status)) break;
    }
    if (status !== 0 && !rows.length) break;
    await delay(250);
  } while (Date.now() < readUntil);
  const versionId = verified?.evidence?.facts.versionId;
  const readback = typeof versionId === "string" ? (await db.query<{ content: string }>(
    "SELECT content FROM memory_versions WHERE tenant_id = $1 AND agent_id = $2 AND id = $3",
    [principal.tenantId, agent.id, versionId],
  )).rows[0] : null;
  return { client, status, verified: verified?.task.operation_stage === "VERIFIED_COMPLETE" && readback?.content === expected,
    verifier: verified?.evidence?.verifier ?? null, elapsedMs: Math.round(performance.now() - start), usage, reportedCostUsd: costUsd,
    toolsObserved, toolErrors, captureStatuses, actualEvidenceSha256: readback ? createHash("sha256").update(readback.content).digest("hex") : null,
    blocker: launchError ?? (status === 0 ? null : /auth|login|oauth/i.test(stderr) ? "CLIENT_AUTH_FAILURE" :
      /permission|denied/i.test(stderr) ? "CLIENT_PERMISSION_FAILURE" : "CLIENT_EXECUTION_FAILURE"),
  };
}

try {
  await worker.start();
  const results = await Promise.all(chosen.map(evaluate));
  console.log(JSON.stringify({ results }, null, 2));
  if (results.some((result) => !result.verified)) process.exitCode = 1;
} finally {
  await worker.stop();
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await rm(fixtures, { recursive: true, force: true });
  await drop();
}
