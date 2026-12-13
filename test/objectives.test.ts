import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { changeAgentModel, configureAgent, createAgent } from "../src/agents/agents.ts";
import type { Db } from "../src/db/pool.ts";
import { claimNext } from "../src/execution/tasks.ts";
import { Worker } from "../src/execution/worker.ts";
import { observe } from "../src/memory/memory.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { advanceObjective, claimObjective, createObjective, objectiveDetails, objectiveInbox, planWithModel, reportObjectiveProgress, submitObjectivePlan } from "../src/intelligence/objectives.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { runOperation } from "../src/operations/kernel.ts";
import { OperationFailure } from "../src/operations/registry.ts";
import { tenant, testDatabase } from "./helpers.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop?.());

test("an external planner can recover a lease, replan across agents, and earn independent goal evidence", async () => {
  const owner = await tenant(db);
  const rival = await tenant(db);
  const planner = await createAgent(db, owner.principal, { name: "Planner", role: "Operator", model: "first-model" });
  const executor = await createAgent(db, owner.principal, { name: "Executor", role: "Operator" });
  const credentials = await createPrincipal(db, owner.principal, { name: "External Planner", role: "operator", agentId: planner.id });
  const actor = { ...owner.principal, principalId: credentials.principalId, role: "operator" as const, agentId: planner.id };
  const typed = new OperationFailure({ cause: "technical", code: "FIXTURE_TEMPORARILY_UNAVAILABLE", message: "Fixture cannot be used" });
  const registry = createCapabilityRegistry().register({
    id: "fixture.unavailable", description: "Exercise the real recovery gates", validate: (parameters) => parameters,
    approaches: [1, 2, 3].map((i) => ({ id: `route-${i}`, description: `Authorized route ${i}`,
      async research() { return { available: true, reason: "Route was checked" }; },
      async execute() { throw typed; },
    })),
    verifier: { id: "independent-fixture", async check() { return { passed: true, facts: { observed: true } }; } },
  });
  const acceptance = { capability: "memory.verify", objective: "Read the resulting evidence", parameters: { content: "Verified handoff", source: "objective" } };
  const definition = { goal: "Verify an unfamiliar handoff", idempotencyKey: "test-objective", executorIds: [executor.id],
    allowedCapabilities: ["fixture.unavailable", "memory.capture", "memory.verify"], acceptanceAgentId: executor.id, acceptance };
  const objective = await createObjective(db, registry, owner.principal, planner.id, definition);
  assert.equal((await createObjective(db, registry, owner.principal, planner.id, definition)).id, objective.id);
  assert.equal((await objectiveInbox(db, actor)).length, 1);
  assert.equal((await objectiveInbox(db, rival.principal)).length, 0);
  await assert.rejects(objectiveDetails(db, rival.principal, objective.id), { status: 404 });
  await assert.rejects(db.query("UPDATE agent_objectives SET stage='VERIFIED_COMPLETE' WHERE id=$1", [objective.id]), { code: "23514" });

  const stale = await claimObjective(db, actor, objective.id);
  await assert.rejects(claimObjective(db, actor, objective.id), { status: 409 });
  await changeAgentModel(db, owner.principal, planner.id, { model: "replacement-model" });
  await db.query("UPDATE agent_objectives SET lease_until=now()-interval '1 second' WHERE id=$1", [objective.id]);
  const current = await claimObjective(db, actor, objective.id);
  await assert.rejects(reportObjectiveProgress(db, actor, objective.id, { leaseToken: stale.leaseToken, note: "obsolete" }), { status: 409 });
  await reportObjectiveProgress(db, actor, objective.id, { leaseToken: current.leaseToken, note: "Evaluating the registered routes" });
  await assert.rejects(submitObjectivePlan(db, registry, actor, objective.id, {
    leaseToken: current.leaseToken, rationale: "Check a cycle guard",
    steps: [{ key: "bad", capability: "memory.capture", objective: "Refuse future dependency",
      parameters: { content: "This cannot be written", source: "objective" }, dependsOn: ["future"] }],
  }), { status: 400 });

  const first = await submitObjectivePlan(db, registry, actor, objective.id, { leaseToken: current.leaseToken,
    rationale: "Try the discovered fixture routes first", steps: [{ key: "probe", capability: "fixture.unavailable", objective: "Check the fixture" }] });
  async function runQueued() {
    for (let task = await claimNext(db, "objective-test", 30000); task; task = await claimNext(db, "objective-test", 30000)) {
      await runOperation(db, task, "objective-test", registry, new AbortController().signal);
    }
  }
  async function advance() {
    await db.query("UPDATE agent_objectives SET next_check=now() WHERE id=$1", [objective.id]);
    await advanceObjective(db, registry);
  }

  await runQueued();
  await advance();
  const replanning = await objectiveDetails(db, actor, objective.id);
  assert.equal(replanning.objective.stage, "REPLANNING");
  assert.equal(replanning.steps[0]?.task_id, first.steps.probe);
  assert.equal(replanning.steps[0]?.failure_cause, "technical");
  const audit = (await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM operation_history WHERE task_id=$1 AND event='attempt_started'", [first.steps.probe],
  )).rows[0];
  assert.equal(audit?.n, 3);

  const followup = await claimObjective(db, actor, objective.id);
  const plan = await submitObjectivePlan(db, registry, actor, objective.id, { leaseToken: followup.leaseToken,
    rationale: "Replace the failing probe with a governed handoff and verify the result",
    hypothesis: { statement: "The alternate handoff is readable after capture", expected: "A verified memory version", stepKey: "review" },
    steps: [{ key: "capture", capability: "memory.capture", objective: "Write the handoff",
      parameters: { content: "Verified handoff", source: "objective" } },
    { key: "review", ...acceptance, dependsOn: ["capture"] }] });
  assert.equal(Object.keys(plan.steps).length, 2);
  await runQueued();
  await advance();
  const verifying = await objectiveDetails(db, actor, objective.id);
  assert.equal(verifying.objective.stage, "VERIFYING");
  assert.equal(verifying.objective.evidence_id, null);
  assert.ok(verifying.steps.every((step) => step.agent_id === executor.id && step.evidence));
  await runQueued();
  await advance();
  const complete = await objectiveDetails(db, actor, objective.id);
  assert.equal(complete.objective.stage, "VERIFIED_COMPLETE");
  assert.ok(complete.objective.evidence_id);
  assert.deepEqual(complete.stepHistory.map(({ revision, step_key }) => [revision, step_key]),
    [[1, "probe"], [2, "capture"], [2, "review"]]);
  const probe = complete.events.find(({ event }) => event === "hypothesis_check_finished")?.detail;
  assert.equal(probe?.outcome, "verified");
  assert.equal(probe?.evidenceId, complete.steps.find(({ step_key }) => step_key === "review")?.evidence);
  assert.equal((await objectiveInbox(db, actor)).length, 0);
});

test("managed planning replans after failed acceptance and independently verifies the alternative", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Managed planner", role: "Operator" });
  const registry = createCapabilityRegistry();
  await observe(db, principal, agent.id, { content: "Amethyst handoff instructions", source: "archive" });
  const acceptance = { capability: "memory.verify", objective: "Inspect Amethyst acceptance", parameters: { content: "Amethyst final record", source: "managed-work" } };
  const objective = await createObjective(db, registry, principal, agent.id, {
    goal: "Reconstruct the Amethyst handoff", idempotencyKey: "managed-fixture", plannerMode: "model",
    allowedCapabilities: ["memory.capture"], acceptance,
  });
  let proposals = 0;
  const fake = fakeRuntime({}, async () => {
    const first = ++proposals === 1;
    const checkpoint = first ? "checkpoint" : "existing-checkpoint";
    return { actualModel: "managed-fixture-model", text: JSON.stringify({
      rationale: "Apply historical operating instructions",
      steps: [
        { key: checkpoint, capability: "memory.capture", objective: "Record independently verified preparation",
          parameters: { content: "Amethyst preparation receipt", source: "managed-work" } },
        { key: "apply", capability: "memory.capture", objective: "Capture the handoff", dependsOn: [checkpoint],
          parameters: first ? { ...acceptance.parameters, content: "Unverified draft" } : acceptance.parameters },
      ],
    }) };
  });
  assert.equal(await planWithModel(db, registry, fake.registry, null), true);
  assert.match(fake.requests[0]?.messages[1]?.content ?? "", /Amethyst handoff instructions/);
  const worker = new Worker({ db, registry: fake.registry, capabilities: registry, workerId: "managed-test", log: () => {} });
  for (let i = 0; i < 8; i++) {
    await db.query("UPDATE agent_objectives SET next_check=now() WHERE id=$1", [objective.id]);
    await worker.tick();
    await worker.drain();
  }
  const result = await objectiveDetails(db, principal, objective.id);
  assert.equal(proposals, 2);
  assert.match(fake.requests[1]?.messages[1]?.content ?? "", /new_plan_needed/);
  assert.deepEqual(result.stepHistory.map(({ revision }) => revision), [1, 1, 2, 2]);
  assert.equal(result.stepHistory.find(({ step_key }) => step_key === "checkpoint")?.task_id,
    result.stepHistory.find(({ step_key }) => step_key === "existing-checkpoint")?.task_id);
  assert.equal(result.objective.stage, "VERIFIED_COMPLETE");
  assert.ok(result.events.some(({ event }) => event === "managed_plan_returned"));
});

test("a security-blocked step cannot be rerouted by an objective planner", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Bound planner", role: "Operator" });
  const credentials = await createPrincipal(db, principal, { name: "Boundary planner", role: "operator", agentId: agent.id });
  const actor = { ...principal, principalId: credentials.principalId, role: "operator" as const, agentId: agent.id };
  let dispatched = 0;
  const registry = createCapabilityRegistry().register({
    id: "fixture.boundary", description: "Exercise a binding security boundary", validate: (value) => value,
    approaches: ["first", "alternative"].map((id) => ({
      id, description: "Check a registered route", async research() { return { available: true, reason: "Known route" }; },
      async execute() {
        dispatched++;
        throw new OperationFailure({ cause: "security", code: "FIXTURE_DENIED", message: "A binding security boundary was reached" });
      },
    })),
    verifier: { id: "fixture-boundary-verifier", async check() { return { passed: true, facts: { checked: true } }; } },
  });
  const objective = await createObjective(db, registry, principal, agent.id, {
    goal: "Check the fixture boundary", idempotencyKey: "objective-boundary", allowedCapabilities: ["fixture.boundary"],
    acceptance: { capability: "memory.verify", objective: "Check a result", parameters: { content: "Unreachable definition" } },
  });
  const claim = await claimObjective(db, actor, objective.id);
  await submitObjectivePlan(db, registry, actor, objective.id, { leaseToken: claim.leaseToken, rationale: "Try the first allowed route",
    steps: [{ key: "fixture", capability: "fixture.boundary", objective: "Exercise the denial" }] });
  const task = await claimNext(db, "boundary-test", 30000);
  assert.ok(task);
  await runOperation(db, task, "boundary-test", registry, new AbortController().signal);
  await advanceObjective(db, registry);
  const blocked = await objectiveDetails(db, actor, objective.id);
  assert.equal(blocked.objective.stage, "BLOCKED");
  assert.equal(blocked.steps[0]?.failure_cause, "security");
  assert.equal(dispatched, 1);
  assert.equal(blocked.objective.acceptance_task_id, null);
  await assert.rejects(claimObjective(db, actor, objective.id), { status: 409 });
});

test("the idle worker emits one durable warning when an objective deadline approaches", async () => {
  const { principal } = await tenant(db);
  const planner = await createAgent(db, principal, { name: "Deadline planner", role: "Operator" });
  const registry = createCapabilityRegistry();
  const objective = await createObjective(db, registry, principal, planner.id, {
    goal: "Watch an upcoming deadline", idempotencyKey: "deadline-fixture", allowedCapabilities: ["memory.verify"],
    deadline: new Date(Date.now() + 180000).toISOString(),
    acceptance: { capability: "memory.verify", objective: "Check the deadline handoff", parameters: { content: "Expected deadline evidence" } },
  });
  const worker = new Worker({ db, registry: fakeRuntime().registry, capabilities: registry, workerId: "deadline-worker", log: () => {} });
  assert.equal(await worker.tick(), false);
  await db.query("UPDATE agent_objectives SET next_check=now() WHERE id=$1", [objective.id]);
  await worker.tick();
  const result = await objectiveDetails(db, principal, objective.id);
  assert.equal(result.events.filter((event) => event.event === "deadline_approaching").length, 1);
  assert.equal(result.objective.stage, "RECEIVED");
});

test("objective verification resumes after the existing acceptance agent is re-enabled", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Restorable verifier", role: "Operator" });
  const registry = createCapabilityRegistry();
  const parameters = { content: "Reauthorized acceptance fixture", source: "restored-authority" };
  const objective = await createObjective(db, registry, principal, agent.id, {
    goal: "Verify the authorized fixture", idempotencyKey: "held-acceptance", plannerMode: "model",
    allowedCapabilities: ["memory.capture"],
    acceptance: { capability: "memory.verify", objective: "Independently read back the fixture", parameters },
  });
  const { registry: runtimes } = fakeRuntime({}, async () => ({ actualModel: null, text: JSON.stringify({
    rationale: "Capture the fixture for independent read-back",
    steps: [{ key: "capture", capability: "memory.capture", objective: "Record the fixture", parameters }],
  }) }));
  assert.equal(await planWithModel(db, registry, runtimes, null), true);
  const [capture] = (await objectiveDetails(db, principal, objective.id)).steps;
  const workerId = "restored-authority-worker";
  const claimed = await claimNext(db, workerId, 30_000);
  assert.ok(claimed && claimed.id === capture?.task_id);
  await runOperation(db, claimed, workerId, registry, new AbortController().signal);
  const advance = async () => {
    await db.query("UPDATE agent_objectives SET next_check=clock_timestamp() WHERE id=$1", [objective.id]);
    await advanceObjective(db, registry);
    return objectiveDetails(db, principal, objective.id);
  };
  await configureAgent(db, principal, agent.id, { enabled: false });
  assert.equal((await advance()).objective.stage, "AWAITING_AUTHORIZATION");
  assert.equal((await advance()).objective.acceptance_task_id, null);
  await configureAgent(db, principal, agent.id, { enabled: true });
  assert.equal((await advance()).objective.stage, "EXECUTING");
  const verifying = await advance();
  assert.equal(verifying.objective.stage, "VERIFYING");
  assert.equal(verifying.steps[0]?.task_id, capture.task_id);
  const verifier = await claimNext(db, workerId, 30_000);
  assert.ok(verifier && verifier.id === verifying.objective.acceptance_task_id);
  await runOperation(db, verifier, workerId, registry, new AbortController().signal);
  const complete = await advance();
  assert.equal(complete.objective.stage, "VERIFIED_COMPLETE");
  assert.ok(complete.objective.evidence_id);
  assert.equal(complete.events.filter(({ event }) => event === "acceptance_authority_restored").length, 1);
});
