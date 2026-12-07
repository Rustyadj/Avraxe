/** Opt-in: invokes installed, already-authenticated coding clients against a disposable Avraxe service. */
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAgent } from "../src/agents/agents.ts";
import { Worker } from "../src/execution/worker.ts";
import { createApp } from "../src/http/app.ts";
import { createObjective, objectiveDetails } from "../src/intelligence/objectives.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { launchPendingObjective } from "../src/integrations/native-command.ts";
import { invokeNative } from "../src/integrations/native-client.ts";
import { observe } from "../src/memory/memory.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { enqueueOperation, operationDetails, promoteOperationProcedure } from "../src/operations/kernel.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const handoff = process.argv.includes("--objective-handoff");
const chosen = process.argv.slice(2).filter((arg) => arg !== "--objective-handoff");
if (!chosen.length || chosen.some((client) => client !== "codex" && client !== "claude")) {
  throw new Error("Select authorized native clients: codex and/or claude");
}
if (handoff && chosen.length !== 2) throw new Error("Objective handoff requires two native clients in launch order");
const { db, drop } = await testDatabase();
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
  const telemetry = await launch(client, credentials.token, names, prompt, ["avraxe_take_the_wheel"]);
  const { status } = telemetry;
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
  return { ...telemetry, verified: verified?.task.operation_stage === "VERIFIED_COMPLETE" && readback?.content === expected,
    verifier: verified?.evidence?.verifier ?? null, captureStatuses,
    actualEvidenceSha256: readback ? createHash("sha256").update(readback.content).digest("hex") : null,
  };
}

function launch(client: string, token: string, names: string[], prompt: string, writes: string[]) {
  return invokeNative(client, token, names, prompt, writes, origin, cli);
}

async function evaluateHandoff() {
  const { principal } = await tenant(db, "Native objective handoff");
  const planner = await createAgent(db, principal, { name: "Persistent planner", role: "Objective planner" });
  const executor = await createAgent(db, principal, { name: "Independent worker", role: "Objective executor" });
  const identity = await createPrincipal(db, principal, { name: "One identity across native sessions", agentId: planner.id, role: "operator" });
  const marker = "Cobalt handoff marker " + randomBytes(8).toString("hex");
  await observe(db, principal, planner.id, { content: marker, source: "native-objective-seed", validFrom: "2020-01-02T00:00:00Z" });
  const objective = await createObjective(db, capabilities, principal, planner.id, {
    goal: "Recover the exact full Cobalt handoff marker by recalling planner memory at validAt 2020-03-01T00:00:00Z. Submit a memory.capture step with the exact complete recalled string as content and native-objective-result as source.",
    idempotencyKey: "native-objective-pair", executorIds: [executor.id], acceptanceAgentId: executor.id,
    allowedCapabilities: ["memory.verify", "memory.capture"], acceptance: {
      capability: "memory.verify", objective: "Read the independently stored handoff", parameters: { content: marker, source: "native-objective-result" },
    },
  });
  const enabled = ["avraxe_objective_inbox", "avraxe_objective_status", "avraxe_claim_objective", "avraxe_objective_progress",
    "avraxe_memory_recall", "avraxe_submit_objective_plan"];
  const writes = ["avraxe_claim_objective", "avraxe_objective_progress", "avraxe_submit_objective_plan"];
  async function waitFor(stage: string) {
    const limit = Date.now() + 30000;
    let view = await objectiveDetails(db, principal, objective.id);
    while (Date.now() < limit && view.objective.stage !== stage &&
      !["BLOCKED", "AWAITING_AUTHORIZATION", "VERIFIED_COMPLETE"].includes(view.objective.stage)) {
      await delay(300);
      view = await objectiveDetails(db, principal, objective.id);
    }
    return view;
  }
  const initial = await launch(chosen[0]!, identity.token, enabled,
    "Use only Avraxe MCP. Open your objective inbox and claim the objective. This first session is the deliberate unavailable-record calibration. " +
    "Submit one plan step with key probe, capability memory.verify, objective Check legacy archive, parameters content Unavailable legacy marker, " +
    "source legacy-archive and factKey legacy.missing. Report one brief progress note before submitting. Then stop.", writes);
  const intermediate = await waitFor("REPLANNING");
  if (intermediate.objective.stage !== "REPLANNING") return { verified: false, initial, intermediateStage: intermediate.objective.stage };
  const resumed = await launchPendingObjective(chosen[1]!, { AVRAXE_API_URL: origin, AVRAXE_AGENT_TOKEN: identity.token });
  const terminal = await waitFor("VERIFIED_COMPLETE");
  const accepted = terminal.objective.acceptance_task_id ? await operationDetails(db, principal, terminal.objective.acceptance_task_id) : null;
  const verified = terminal.objective.stage === "VERIFIED_COMPLETE" && Boolean(accepted?.evidence && terminal.objective.evidence_id);
  const procedure = verified && terminal.objective.acceptance_task_id
    ? await promoteOperationProcedure(db, principal, terminal.objective.acceptance_task_id) : null;
  return { verified, initial, resumed, stage: terminal.objective.stage, revisions: terminal.objective.revision,
    progressNotes: terminal.events.filter((event) => event.event === "planner_note").length,
    routing: terminal.steps.map(({ agent_id, stage }) => ({ delegated: agent_id === executor.id, stage })),
    failure: intermediate.steps[0]?.failure_code, verifier: accepted?.evidence?.verifier, procedureId: procedure?.id ?? null };
}

try {
  await worker.start();
  const results = handoff ? [await evaluateHandoff()] : await Promise.all(chosen.map(evaluate));
  console.log(JSON.stringify({ results }, null, 2));
  if (results.some((result) => !result.verified)) process.exitCode = 1;
} finally {
  await worker.stop();
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await drop();
}
