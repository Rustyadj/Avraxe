import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { createAgent } from "../src/agents/agents.ts";
import type { Db } from "../src/db/pool.ts";
import { AppError } from "../src/errors.ts";
import { claimNext, enqueueChat, getTask, runtimeFailureHistory } from "../src/execution/tasks.ts";
import { Worker } from "../src/execution/worker.ts";
import { createApp } from "../src/http/app.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { advanceObjective, claimObjective, createObjective, objectiveDetails, planWithModel, submitObjectivePlan } from "../src/intelligence/objectives.ts";
import { snapshot } from "../src/memory/memory.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { enqueueOperation, operationDetails, runOperation } from "../src/operations/kernel.ts";
import { classifyFailure, OperationFailure } from "../src/operations/registry.ts";
import { consolidateRecoveries } from "../src/recovery/memory.ts";
import { recoveryMetrics } from "../src/recovery/metrics.ts";
import { openAiCompatibleRuntime } from "../src/runtimes/openai-compatible.ts";
import { RuntimeDeclined, RuntimeError, RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import { tenant, testDatabase } from "./helpers.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop());

test("classification distinguishes bindings from operational failures", () => {
  for (const [error, expected, recoverable] of [
    [new RuntimeDeclined(), "binding_provider_restriction", false],
    [new RuntimeError("rate limited", true, 429), "temporary_service_failure", true],
    [new RuntimeError("bad credential", false, 401), "missing_credentials", false],
    [new RuntimeError("forbidden", false, 403), "authorization_restriction", false],
    [new AppError(503, "MODEL_UNAVAILABLE", "selected model unavailable"), "incorrect_capability_assumption", true],
  ] as const) {
    const failure = classifyFailure(error);
    assert.equal(failure.classification, expected);
    assert.equal(failure.recoverable, recoverable);
    assert.ok(failure.nextAction);
  }
});

test("Postgres evaluation shows verified strategy reuse reduces attempts from three to one", async () => {
  const { principal } = await tenant(db);
  const outsider = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Learning operator", role: "Operator" });
  const calls: string[] = [];
  const registry = createCapabilityRegistry().register({
    id: "fixture.recovery", description: "Recover a known record", validate: (parameters) => parameters,
    approaches: ["primary", "mirror", "archive"].map((id) => ({
      id, description: "Read an authorized fixture source",
      async research() { return { available: true, reason: "Route is installed" }; },
      async execute() {
        calls.push(id);
        if (id !== "archive") throw new OperationFailure({ cause: "technical", code: "SOURCE_OFFLINE", message: "Fixture source offline", retryable: true });
        return { value: 42 };
      },
    })),
    verifier: { id: "fixture-authority", async check(_parameters, candidate) {
      assert.equal(candidate.value, 42);
      return { passed: true, facts: { authorityRecord: 42 } };
    } },
  });
  const request = { mode: "take_the_wheel", objective: "Recover a fixture value", capability: "fixture.recovery", parameters: { target: "fixture" } };
  async function run() {
    const { task } = await enqueueOperation(db, registry, principal, agent.id, request);
    const claimed = await claimNext(db, "recovery-eval", 30_000);
    assert.equal(claimed?.id, task.id);
    await runOperation(db, claimed!, "recovery-eval", registry, new AbortController().signal);
    return operationDetails(db, principal, task.id);
  }
  const first = await run();
  assert.equal(first.history.filter((row) => row.event === "approach_researched").length, 3);
  assert.deepEqual(calls, ["primary", "mirror", "archive"]);
  assert.equal(first.evidence?.facts.authorityRecord, 42);
  await Promise.all([consolidateRecoveries(db), consolidateRecoveries(db)]);
  assert.equal(await consolidateRecoveries(db), 0);
  const memories = await snapshot(db, principal, agent.id, { validAt: null, knownAt: null });
  assert.equal(memories.filter((memory) => memory.kind === "procedural").length, 1);
  await assert.rejects(recoveryMetrics(db, outsider.principal, agent.id), { status: 404 });

  calls.length = 0;
  const second = await run();
  assert.equal(second.evidence?.approach, "archive");
  assert.deepEqual(calls, ["archive"]);
  const metrics = await recoveryMetrics(db, principal, agent.id);
  assert.equal(metrics.recoverySuccessRate, 1);
  assert.equal(metrics.unnecessaryRefusalRate, 0);
  assert.equal(metrics.averageRecoveryAttempts, 2);
  assert.equal(metrics.successfulStrategyReuse, 1);
  assert.ok(metrics.averageRecoveryLatencyMs! >= 0);
});

test("a managed provider decline is terminal and a successful HTTP reply is independently verified", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Managed planner", role: "Operator" });
  const capabilities = createCapabilityRegistry();
  const acceptance = { capability: "memory.verify", objective: "Read the result", parameters: { content: "Fixture completion", source: "fixture" } };
  let calls = 0;
  const provider = createServer((_request, response) => {
    calls++;
    response.setHeader("content-type", "application/json");
    if (calls === 1) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: { code: "content_policy_violation" } }));
    } else {
      response.end(JSON.stringify({ model: "reported-model", choices: [{ message: { content: JSON.stringify({
        rationale: "Publish the verified fixture", steps: [{ key: "capture", capability: "memory.capture", objective: "Write the result", parameters: acceptance.parameters }],
      }) } }] }));
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const runtime = new RuntimeRegistry().register(openAiCompatibleRuntime({
    url: "http://127.0.0.1:" + address.port, apiKey: "test-only", defaultModel: "selected-model",
  }));
  try {
    const request = { goal: "Run a fixture", plannerMode: "model", allowedCapabilities: ["memory.capture"], acceptance };
    const denied = await createObjective(db, capabilities, principal, agent.id, { ...request, idempotencyKey: "declined" });
    assert.equal(await planWithModel(db, capabilities, runtime, null), true);
    assert.equal(await planWithModel(db, capabilities, runtime, null), false);
    const blocked = await objectiveDetails(db, principal, denied.id);
    assert.equal(blocked.recovery.blocker?.failure.classification, "binding_provider_restriction");
    assert.equal(blocked.recovery.outcome, "blocked");
    assert.equal(calls, 1);
    const allowed = await createObjective(db, capabilities, principal, agent.id, { ...request, idempotencyKey: "allowed" });
    const worker = new Worker({ db, capabilities, registry: runtime, workerId: "http-eval", log: () => {} });
    for (let step = 0; step < 5; step++) {
      await db.query("UPDATE agent_objectives SET next_check=now() WHERE id=$1", [allowed.id]);
      await worker.tick();
      await worker.drain();
    }
    const verified = await objectiveDetails(db, principal, allowed.id);
    assert.equal(verified.recovery.outcome, "complete");
    assert.ok(verified.objective.evidence_id);
    const metrics = await recoveryMetrics(db, principal, agent.id);
    assert.equal(metrics.objectiveCompletionRate, 0.5);
  } finally {
    await new Promise<void>((resolve) => provider.close(() => resolve()));
  }
});

test("a binding operation keeps verified partial work and stops a ready sibling", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Boundary planner", role: "Operator" });
  const key = await createPrincipal(db, principal, { name: "Planner token", role: "operator", agentId: agent.id });
  const actor = { ...principal, principalId: key.principalId, agentId: agent.id, role: "operator" as const };
  const registry = createCapabilityRegistry().register({
    id: "fixture.binding", description: "Observe a provider boundary", validate: (value) => value,
    approaches: [{ id: "fixture", description: "Use the selected provider",
      async research() { return { available: true, reason: "Configured provider" }; },
      async execute() { throw new RuntimeDeclined(); },
    }],
    verifier: { id: "independent-verifier", async check() { throw new Error("Should never verify a decline"); } },
  });
  const parameters = { content: "Already completed fixture", source: "fixture" };
  const objective = await createObjective(db, registry, principal, agent.id, {
    goal: "Complete all authorized fixture work", idempotencyKey: "boundary", allowedCapabilities: ["memory.capture", "fixture.binding"],
    acceptance: { capability: "memory.verify", objective: "Confirm the prior work", parameters },
  });
  const claim = await claimObjective(db, actor, objective.id, "hermes");
  const plan = await submitObjectivePlan(db, registry, actor, objective.id, {
    leaseToken: claim.leaseToken, rationale: "Deliver the first artifact before contacting the provider", steps: [
      { key: "artifact", objective: "Write the prior result", capability: "memory.capture", parameters },
      { key: "boundary", objective: "Call the selected provider", capability: "fixture.binding", dependsOn: ["artifact"] },
      { key: "sibling", objective: "Another route", capability: "memory.capture", dependsOn: ["artifact"], parameters: { ...parameters, content: "Held" } },
    ],
  });
  await db.query("UPDATE tasks SET run_after=clock_timestamp()+interval '5 seconds' WHERE id=$1", [plan.steps.sibling]);
  for (const expected of [plan.steps.artifact, plan.steps.boundary]) {
    const task = await claimNext(db, "boundary-eval", 30_000);
    assert.equal(task?.id, expected);
    await runOperation(db, task!, "boundary-eval", registry, new AbortController().signal);
  }
  await db.query("UPDATE tasks SET run_after=clock_timestamp() WHERE id=$1", [plan.steps.sibling]);
  assert.equal(await claimNext(db, "other-worker", 30_000), null);
  await advanceObjective(db, registry);
  const result = await objectiveDetails(db, actor, objective.id);
  assert.equal(result.recovery.outcome, "partial");
  assert.equal(result.recovery.verifiedWork.length, 1);
  assert.equal(result.steps.find(({ step_key }) => step_key === "sibling")?.status, "cancelled");
  assert.equal((await recoveryMetrics(db, principal, agent.id)).partialCompletionRate, 1);
  await assert.rejects(claimObjective(db, actor, objective.id, "codex"), { status: 409 });
});

test("external HTTP reporting is lease- and tenant-scoped and preserves the client's restriction", async () => {
  const { principal } = await tenant(db);
  const outsider = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Hermes MCP planner", role: "Operator" });
  const identity = await createPrincipal(db, principal, { name: "Hermes token", role: "operator", agentId: agent.id });
  const capabilities = createCapabilityRegistry();
  const objective = await createObjective(db, capabilities, principal, agent.id, {
    goal: "Read a fixture", idempotencyKey: "external", allowedCapabilities: ["memory.verify"],
    acceptance: { capability: "memory.verify", objective: "Read record", parameters: { content: "Fixture" } },
  });
  const app = createApp({ db, capabilities, registry: new RuntimeRegistry(), embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 100, log: () => {} });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const address = app.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const post = (path: string, token: string, body: object) => fetch(origin + path, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify(body),
  });
  const root = "/api/objectives/" + objective.id;
  try {
    const claim = await post(root + "/claim", identity.token, { client: "hermes" });
    assert.equal(claim.status, 200);
    const { leaseToken } = await claim.json();
    const payload = { leaseToken, code: "PROVIDER_REFUSAL" };
    assert.equal((await post(root + "/failure", identity.token, { ...payload, leaseToken: crypto.randomUUID() })).status, 409);
    assert.equal((await post(root + "/failure", outsider.token, payload)).status, 403);
    assert.equal((await post(root + "/failure", identity.token, payload)).status, 200);
    assert.equal((await post(root + "/claim", identity.token, { client: "codex" })).status, 409);
    assert.equal((await objectiveDetails(db, principal, objective.id)).recovery.outcome, "blocked");
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
});

test("chat retry rechecks revoked authority and preserves its original provider", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Chat recovery", role: "Operator" });
  const key = await createPrincipal(db, principal, { name: "Chat credential", role: "operator", agentId: agent.id });
  const actor = { ...principal, principalId: key.principalId, agentId: agent.id, role: "operator" as const };
  const fake = fakeRuntime({}, async () => { throw new RuntimeError("Unavailable", true, 503); });
  const { task } = await enqueueChat(db, fake.registry, actor, agent.id, { message: "Check a fixture" });
  const worker = new Worker({ db, registry: fake.registry, workerId: "chat-recovery", log: () => {} });
  await worker.tick();
  await worker.drain();
  await db.query("UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE principal_id=$1", [key.principalId]);
  await db.query("UPDATE tasks SET run_after=clock_timestamp() WHERE id=$1", [task.id]);
  await worker.tick();
  await worker.drain();
  assert.equal(fake.requests.length, 1);
  assert.equal((await getTask(db, principal, task.id)).status, "failed");
  const history = await runtimeFailureHistory(db, principal, task.id);
  assert.deepEqual(history.map(({ failure }) => failure.classification), ["temporary_service_failure", "authorization_restriction"]);
});
