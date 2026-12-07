import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createAgent } from "../src/agents/agents.ts";
import type { Db } from "../src/db/pool.ts";
import { claimNext, recoverExpiredLeases } from "../src/execution/tasks.ts";
import { Worker } from "../src/execution/worker.ts";
import { revokePrincipalTokens } from "../src/identity/principals.ts";
import { observe } from "../src/memory/memory.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { parseResearchCollections, researchCapability } from "../src/operations/research.ts";
import { parseRepositoryCollections, repositoryResearchCapability } from "../src/operations/repository-research.ts";
import { assignOperation, dispatchDueOperation, operationSchedules, pauseOperationSchedule, scheduleOperation, enqueueOperation, operationDetails, runOperation } from "../src/operations/kernel.ts";
import { CapabilityRegistry, OperationFailure, type Approach } from "../src/operations/registry.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "./helpers.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop?.());

const quiet = () => {};
const available = async () => ({ available: true, reason: "fixture capability available" });
const refusal = (cause: "model_limitation" | "security" | "verification_failed") =>
  new OperationFailure({ cause, code: cause.toUpperCase(), message: "fixture " + cause });

function fixtureRegistry(execute: Approach["execute"][], check: (candidate: Record<string, unknown>) => Promise<Record<string, unknown>>) {
  return new CapabilityRegistry().register({
    id: "fixture",
    description: "Fixture",
    validate: (parameters) => parameters,
    approaches: execute.map((fn, index) => ({ id: `a${index}`, description: `fixture ${index}`, research: available, execute: fn })),
    verifier: {
      id: "independent-check",
      async check(_parameters, candidate) {
        try {
          return { passed: true, facts: await check(candidate) };
        } catch (error) {
          if (error instanceof OperationFailure) return { passed: false, failure: error.failure };
          throw error;
        }
      },
    },
  });
}

async function submit(registry: CapabilityRegistry, options: Record<string, unknown> = {}, capability = "fixture") {
  const owner = await tenant(db);
  const agent = await createAgent(db, owner.principal, { name: "Operator", role: "Operator" });
  const request = { mode: "take_the_wheel", objective: "Verify the objective", capability, ...options };
  const { task } = await enqueueOperation(db, registry, owner.principal, agent.id, request);
  return { ...owner, agent, task, request };
}

async function run(registry: CapabilityRegistry) {
  const worker = new Worker({ db, registry: new RuntimeRegistry(), capabilities: registry, workerId: "operator-test", log: quiet });
  while (await worker.tick()) await worker.drain();
}

test("takes ownership, recovers from refusal and false success, then selects a verified strategy next time", async () => {
  const calls: string[] = [];
  const registry = fixtureRegistry([
    async () => { calls.push("a0"); throw refusal("model_limitation"); },
    async () => { calls.push("a1"); return { claimed: "wrong" }; },
    async () => { calls.push("a2"); return { claimed: "actual" }; },
  ], async (candidate) => {
    if (candidate.claimed !== "actual") throw refusal("verification_failed");
    return { actual: "from independent acceptance test" };
  });
  const { principal, agent, task } = await submit(registry);
  await run(registry);
  const view = await operationDetails(db, principal, task.id);
  assert.equal(view.task.operation_stage, "VERIFIED_COMPLETE");
  assert.equal(view.evidence?.verifier, "independent-check");
  assert.equal(view.evidence?.approach, "a2");
  assert.equal(view.history.filter(({ event }) => event === "approach_researched").length, 3);
  assert.deepEqual(view.history.filter(({ event }) => event === "attempt_failed").map(({ detail }) => detail.cause), ["model_limitation", "verification_failed"]);
  assert.deepEqual(calls, ["a0", "a1", "a2"]);
  const another = await enqueueOperation(db, registry, principal, agent.id, {
    mode: "take_the_wheel", objective: "Verify on a later run", capability: "fixture",
  });
  await run(registry);
  assert.equal((await operationDetails(db, principal, another.task.id)).task.status, "succeeded");
  assert.deepEqual(calls, ["a0", "a1", "a2", "a2"]);
});

test("database refuses completion without durable verification; repeated false claims exhaust the bounded catalog", async () => {
  const registry = fixtureRegistry(Array.from({ length: 3 }, () => async () => ({ plausible: true })),
    async () => { throw refusal("verification_failed"); });
  const { principal, task } = await submit(registry);
  await assert.rejects(db.query(
    "UPDATE tasks SET status = 'succeeded', operation_stage = 'VERIFIED_COMPLETE', output = '{}', finished_at = now() WHERE id = $1", [task.id],
  ), { code: "23514" });
  await assert.rejects(db.query(
    "UPDATE tasks SET status = 'succeeded', operation_stage = 'VERIFIED_COMPLETE', verified_evidence_id = gen_random_uuid(), output = '{}', finished_at = now() WHERE id = $1", [task.id],
  ), { code: "23503" });
  await run(registry);
  const view = await operationDetails(db, principal, task.id);
  assert.equal(view.task.operation_stage, "BLOCKED");
  assert.equal(view.evidence, null);
  assert.equal(view.history.filter(({ event }) => event === "attempt_started").length, 3);
  assert.equal(view.history.at(-1)?.detail.attempted, 3);
  assert.equal(await claimNext(db, "later", 30_000), null);
});

test("security boundary halts alternate dispatch and revoked scheduled authority is escalated", async () => {
  let calls = 0;
  const registry = fixtureRegistry([
    async () => { calls++; throw refusal("security"); },
    async () => { calls++; return {}; },
    async () => { calls++; return {}; },
  ], async () => ({ verified: true }));
  const first = await submit(registry);
  await run(registry);
  assert.equal((await operationDetails(db, first.principal, first.task.id)).history.at(-1)?.detail.cause, "security");
  assert.equal(calls, 1);
  const scheduled = await submit(registry, { runAt: "2050-01-01T00:00:00Z" });
  await run(registry);
  assert.equal((await operationDetails(db, scheduled.principal, scheduled.task.id)).task.operation_stage, "RECEIVED");
  await revokePrincipalTokens(db, scheduled.principal, scheduled.principal.principalId);
  await db.query("UPDATE tasks SET run_after = clock_timestamp() WHERE id = $1", [scheduled.task.id]);
  await run(registry);
  assert.equal((await operationDetails(db, scheduled.principal, scheduled.task.id)).task.operation_stage, "AWAITING_AUTHORIZATION");
  assert.equal(calls, 1);
});

test("a new worker resumes an expired lease without redispatching the recorded approach", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const registry = fixtureRegistry([
    async () => { entered(); await pending; return { stale: true }; },
    async () => ({ good: true }),
    async () => ({ good: true }),
  ], async (candidate) => {
    assert.equal(candidate.good, true);
    return { verified: true };
  });
  const { task, principal } = await submit(registry);
  const claim = (await claimNext(db, "lost-worker", 30_000))!;
  const old = runOperation(db, claim, "lost-worker", registry, new AbortController().signal);
  await started;
  try {
    await db.query("UPDATE tasks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [task.id]);
    assert.equal((await recoverExpiredLeases(db)).length, 1);
    await run(registry);
  } finally {
    release();
  }
  await assert.rejects(old, { name: "LeaseLost" });
  const view = await operationDetails(db, principal, task.id);
  assert.equal(view.task.operation_stage, "VERIFIED_COMPLETE");
  assert.deepEqual(view.history.filter(({ event }) => event === "attempt_started").map(({ approach }) => approach), ["a0", "a1"]);
  assert.ok(view.history.some(({ event }) => event === "lease_expired"));
});

test("real scoped memory verification falls back to an exact read and never finds another tenant's records", async () => {
  const registry = createCapabilityRegistry();
  const source = await submit(registry, { parameters: { content: "the", source: "test" } }, "memory.verify");
  const memory = await observe(db, source.principal, source.agent.id, { content: "the", source: "test" });
  const other = await submit(registry, { parameters: { content: "the", source: "test" } }, "memory.verify");
  await run(registry);
  const result = await operationDetails(db, source.principal, source.task.id);
  assert.equal(result.evidence?.facts.versionId, memory.id);
  assert.equal(result.evidence?.approach, "exact-snapshot");
  assert.equal((await operationDetails(db, other.principal, other.task.id)).task.operation_stage, "BLOCKED");
  await assert.rejects(operationDetails(db, other.principal, source.task.id), { code: "NOT_FOUND" });
});

test("authorized HTTP probes replan after a misleading 2xx and verify a fresh JSON assertion", async () => {
  const paths: string[] = [];
  let healthy = false;
  const service = createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    if (req.url === "/status") healthy = true;
    if (req.url === "/ready") res.statusCode = 503;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ healthy }));
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  try {
    const address = service.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const { principal } = await tenant(db);
    const agent = await createAgent(db, principal, { name: "Service operator", role: "Check health" });
    const registry = createCapabilityRegistry({ healthTargets: JSON.stringify([{
      tenantId: principal.tenantId, agentId: agent.id, id: "staging", liveness: origin + "/health",
      readiness: origin + "/ready", status: origin + "/status", acceptance: origin + "/proof", field: "healthy",
    }]) });
    const request = { mode: "take_the_wheel", capability: "http.health", objective: "Confirm the service is healthy", parameters: { target: "staging" } };
    const { task } = await enqueueOperation(db, registry, principal, agent.id, request);
    const outsider = await submit(registry, request, "http.health");
    await run(registry);
    const operation = await operationDetails(db, principal, task.id);
    assert.deepEqual(operation.evidence?.facts, { target: "staging", status: 200, field: "healthy", value: true });
    assert.deepEqual(paths, ["HEAD /health", "GET /proof", "GET /ready", "GET /status", "GET /proof"]);
    assert.equal((await operationDetails(db, outsider.principal, outsider.task.id)).task.operation_stage, "AWAITING_AUTHORIZATION");
  } finally {
    await new Promise<void>((resolve) => service.close(() => resolve()));
  }
});

test("a capture resumes from its committed receipt without writing twice", async () => {
  const standard = createCapabilityRegistry();
  const capture = standard.get("memory.capture")!;
  const direct = capture.approaches[0]!;
  let captured!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { captured = resolve; });
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const interrupted = new CapabilityRegistry().register({ ...capture, approaches: [{
    ...direct, async execute(parameters, context) {
      const candidate = await direct.execute(parameters, context);
      captured();
      await pending;
      return candidate;
    },
  }, ...capture.approaches.slice(1)] });
  const { principal, task } = await submit(interrupted, { parameters: { content: "Record the validation method", source: "owner" } }, "memory.capture");
  const claim = (await claimNext(db, "capture-worker", 30_000))!;
  const old = runOperation(db, claim, "capture-worker", interrupted, new AbortController().signal);
  await started;
  try {
    await db.query("UPDATE tasks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [task.id]);
    await recoverExpiredLeases(db);
    await run(standard);
  } finally {
    finish();
  }
  await assert.rejects(old, { name: "LeaseLost" });
  const result = await operationDetails(db, principal, task.id);
  assert.equal(result.evidence?.approach, "recover-receipt");
  assert.equal((await db.query("SELECT 1 FROM memory_versions WHERE tenant_id = $1 AND agent_id = $2", [task.tenant_id, task.agent_id])).rowCount, 1);
});

test("reauthorization requires an owner and retains the scheduled operation and recorded history", async () => {
  const { createPrincipal } = await import("../src/identity/principals.ts");
  const { reauthorizeOperation } = await import("../src/operations/kernel.ts");
  const registry = fixtureRegistry(Array.from({ length: 3 }, () => async () => ({})), async () => ({ verified: true }));
  const { principal: owner } = await tenant(db);
  const agent = await createAgent(db, owner, { name: "Agent", role: "Operator" });
  const bound = await createPrincipal(db, owner, { name: "Runtime", role: "operator", agentId: agent.id });
  const actor = { principalId: bound.principalId, tenantId: owner.tenantId, agentId: agent.id, role: "operator", name: "Runtime" } as const;
  const { task } = await enqueueOperation(db, registry, actor, agent.id, { mode: "take_the_wheel", capability: "fixture", objective: "Verify" });
  await revokePrincipalTokens(db, owner, actor.principalId);
  await run(registry);
  await assert.rejects(reauthorizeOperation(db, actor, task.id), { code: "FORBIDDEN" });
  await reauthorizeOperation(db, owner, task.id);
  await run(registry);
  const result = await operationDetails(db, owner, task.id);
  assert.equal(result.task.operation_stage, "VERIFIED_COMPLETE");
  assert.ok(result.history.some(({ event }) => event === "reauthorized"));
});

test("a long-running operation stays fenced across its initial expiry and verifies once", async () => {
  const { setTimeout } = await import("node:timers/promises");
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const registry = fixtureRegistry([
    async () => { entered(); await pending; return { execution: "finished" }; },
    async () => ({}),
    async () => ({}),
  ], async (candidate) => ({ accepted: candidate.execution === "finished" }));
  const { task, principal } = await submit(registry);
  const worker = new Worker({ db, registry: new RuntimeRegistry(), capabilities: registry,
    workerId: "long-operation", leaseMs: 3500, log: quiet });
  assert.equal(await worker.tick(), true);
  await started;
  try {
    const initial = await operationDetails(db, principal, task.id);
    assert.ok(initial.task.lease_expires_at);
    await setTimeout(Math.max(0, initial.task.lease_expires_at.getTime() - Date.now()) + 100);
    const live = await operationDetails(db, principal, task.id);
    assert.ok(live.task.lease_expires_at! > initial.task.lease_expires_at);
    assert.deepEqual(await recoverExpiredLeases(db), []);
    assert.equal(await claimNext(db, "other-worker", 30_000), null);
  } finally {
    finish();
    await worker.drain();
  }
  const result = await operationDetails(db, principal, task.id);
  assert.equal(result.task.operation_stage, "VERIFIED_COMPLETE");
  assert.equal(result.history.filter(({ event }) => event === "attempt_started").length, 1);
});

test("a reusable procedure requires an owner and verified provenance; repeated promotion consolidates", async () => {
  const { promoteOperationProcedure } = await import("../src/operations/kernel.ts");
  const registry = fixtureRegistry([
    async () => { throw refusal("model_limitation"); },
    async () => ({ valid: true }),
    async () => ({ valid: true }),
  ], async () => ({ observed: true }));
  const { task, principal, agent } = await submit(registry, { parameters: { privateInput: "private fixture data" } });
  await assert.rejects(promoteOperationProcedure(db, principal, task.id), { code: "CONFLICT" });
  await run(registry);
  const observer = { ...principal, role: "operator", agentId: agent.id } as const;
  await assert.rejects(promoteOperationProcedure(db, observer, task.id), { code: "FORBIDDEN" });
  const lesson = await promoteOperationProcedure(db, principal, task.id);
  assert.match(lesson.content, /a1 approach.*independent-check.*a0: model_limitation/);
  assert.doesNotMatch(lesson.content, /private fixture data/);
  assert.equal(lesson.source, `operation:${task.id}`);
  assert.equal(lesson.kind, "procedural");
  assert.equal((await promoteOperationProcedure(db, principal, task.id)).id, lesson.id);
});

test("cross-agent dependency requires owner visibility and verified proof before claim", async () => {
  const registry = fixtureRegistry([async () => ({ valid: true })], async () => ({ valid: true }));
  const { principal, task, request } = await submit(registry);
  const peer = await createAgent(db, principal, { name: "Delegate", role: "Operator" });
  const dependent = { ...request, dependsOn: [task.id], idempotencyKey: "dependent" };
  const [{ task: child }, retry] = await Promise.all([
    enqueueOperation(db, registry, principal, peer.id, dependent),
    enqueueOperation(db, registry, principal, peer.id, dependent),
  ]);
  assert.equal(child.id, retry.task.id);
  const other = await tenant(db);
  const outsider = await createAgent(db, other.principal, { name: "Outsider", role: "Operator" });
  await assert.rejects(enqueueOperation(db, registry, other.principal, outsider.id, dependent), { status: 404 });
  await assert.rejects(enqueueOperation(db, registry, { ...principal, role: "operator" }, peer.id, { ...dependent, idempotencyKey: "non-owner" }), { status: 403 });

  const claimed = await claimNext(db, "dependency-worker", 30_000);
  assert.equal(claimed?.id, task.id);
  assert.equal(await claimNext(db, "other-worker", 30_000), null);
  await runOperation(db, claimed!, "dependency-worker", registry, new AbortController().signal);
  await run(registry);
  assert.equal((await operationDetails(db, principal, child.id)).task.operation_stage, "VERIFIED_COMPLETE");
});

test("an unsuccessful prerequisite blocks descendants without dispatching them", async () => {
  let calls = 0;
  const registry = fixtureRegistry([async () => { calls++; throw refusal("security"); }], async () => ({ valid: true }));
  const { principal, agent, task, request } = await submit(registry);
  const { task: child } = await enqueueOperation(db, registry, principal, agent.id, { ...request, dependsOn: [task.id] });
  await run(registry);
  const blocked = await operationDetails(db, principal, child.id);
  assert.equal(blocked.task.operation_stage, "BLOCKED");
  assert.equal(blocked.task.attempts, 0);
  assert.equal(blocked.history.at(-1)?.event, "prerequisite_failed");
  assert.equal(calls, 1);
});

test("workspace broker verifies readback and denies grants belonging to other agents", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "File reader", role: "Operator" });
  const peer = await createAgent(db, principal, { name: "Peer", role: "Operator" });
  const file = Buffer.from("verification fixture");
  const session = { sessionId: randomBytes(12).toString("hex"), tenantId: principal.tenantId, agentId: agent.id, workspace: "reports" };
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    requests.push(url.pathname);
    if (req.method !== "GET" || req.headers.authorization !== "Bearer fixture-broker"
      || url.searchParams.get("tenantId") !== principal.tenantId) {
      res.writeHead(403).end();
      return;
    }
    if (url.pathname === "/v1/sessions") return res.end(JSON.stringify([session]));
    if (url.pathname === `/v1/sessions/${session.sessionId}`) return res.end(JSON.stringify(session));
    if (url.pathname === `/v1/sessions/${session.sessionId}/files` && url.searchParams.get("path") === "verified.txt") {
      return res.end(JSON.stringify({ path: "/workspace/verified.txt", contentBase64: file.toString("base64"), bytes: file.length }));
    }
    res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const registry = createCapabilityRegistry({ workspace: { url: `http://127.0.0.1:${address.port}`, token: "fixture-broker",
      grants: [{ tenantId: principal.tenantId, agentId: agent.id, id: "report", workspace: "reports", file: "verified.txt" }] } });
    const sha256 = createHash("sha256").update(file).digest("hex");
    const params = { capability: "workspace.file.verify", objective: "Verify report", mode: "take_the_wheel",
      parameters: { target: "report", sha256 } };
    const { task } = await enqueueOperation(db, registry, principal, agent.id, params);
    const { task: denied } = await enqueueOperation(db, registry, principal, peer.id, params);
    const { task: wrongDigest } = await enqueueOperation(db, registry, principal, agent.id, {
      ...params, parameters: { target: "report", sha256: "0".repeat(64) },
    });
    await run(registry);
    const view = await operationDetails(db, principal, task.id);
    assert.equal(view.task.operation_stage, "VERIFIED_COMPLETE");
    assert.deepEqual(view.evidence?.facts, { target: "report", sha256, bytes: file.length });
    assert.equal((await operationDetails(db, principal, wrongDigest.id)).task.operation_stage, "BLOCKED");
    assert.equal((await operationDetails(db, principal, denied.id)).task.operation_stage, "AWAITING_AUTHORIZATION");
    assert.equal(requests.length, 6);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("research tries another granted publisher and stores independent corroboration", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Researcher", role: "Operator" });
  const peer = await createAgent(db, principal, { name: "Peer", role: "Operator" });
  const quote = "The durable record is the source of truth.";
  const sources = ["https://docs.example.com/one", "https://docs.example.com/two", "https://docs.example.com/three"];
  const corroboration = "https://publisher.example.org/guide";
  const reads: string[] = [];
  const provider: typeof fetch = async (uri) => {
    const url = String(uri);
    reads.push(url);
    return new Response(url === sources[0] ? "Different wording." : quote, { headers: { "content-type": "text/plain" } });
  };
  const collections = parseResearchCollections(JSON.stringify([
    { tenantId: principal.tenantId, agentId: agent.id, id: "documentation", sources, corroboration },
  ]));
  const registry = new CapabilityRegistry().register(researchCapability(collections, provider));
  assert.equal(registry.list({ ...principal, agentId: peer.id }).length, 0);
  const request = { capability: "research.verify_quote", objective: "Check the statement",
    mode: "take_the_wheel", parameters: { collection: "documentation", quote } };
  const { task } = await enqueueOperation(db, registry, principal, agent.id, request);
  await run(registry);
  const view = await operationDetails(db, principal, task.id);
  assert.equal(view.task.operation_stage, "VERIFIED_COMPLETE");
  assert.equal(view.history.filter(({ event }) => event === "approach_researched").length, 3);
  assert.equal(view.history.find(({ event }) => event === "attempt_failed")?.detail.code, "QUOTE_NOT_FOUND");
  assert.deepEqual(reads, [sources[0], sources[1], corroboration]);
  assert.equal(view.evidence?.verifier, "independent-publisher");
  assert.deepEqual(view.evidence?.facts.corroboration, { url: corroboration, sha256: createHash("sha256").update(quote).digest("hex") });
});

test("owner assignment resolves a granted agent and concurrent retries preserve the original assignment", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Assigned worker", role: "Operator" });
  await createAgent(db, principal, { name: "Ineligible peer", role: "Operator" });
  const fixture = fixtureRegistry([async () => ({ ok: true })], async () => ({ ok: true })).get("fixture")!;
  const registry = new CapabilityRegistry().register({
    ...fixture,
    eligible: (parameters, identity) => parameters.target === "reports" && identity.agentId === agent.id,
  });
  const request = { capability: "fixture", objective: "Verify report", mode: "take_the_wheel",
    idempotencyKey: "auto-report", parameters: { target: "reports" } };
  await assert.rejects(assignOperation(db, registry, { ...principal, role: "operator" }, request), { status: 403 });
  const [first, retry] = await Promise.all([
    assignOperation(db, registry, principal, request),
    assignOperation(db, registry, principal, request),
  ]);
  assert.equal(first.task.agent_id, agent.id);
  assert.equal(first.task.id, retry.task.id);
  assert.notEqual(first.created, retry.created);
  await assert.rejects(assignOperation(db, registry, principal, { ...request, objective: "Something else" }), { status: 409 });
  await run(registry);
  const view = await operationDetails(db, principal, first.task.id);
  assert.equal(view.task.operation_stage, "VERIFIED_COMPLETE");
  assert.equal(view.history.filter(({ event }) => event === "agent_assigned").length, 1);
});

test("transient discovery failure is requeued durably with unused approaches", async () => {
  let unavailable = true;
  const registry = new CapabilityRegistry().register({
    id: "fixture", description: "Recover a transient discovery outage", validate: (parameters) => parameters,
    approaches: [0, 1, 2].map((idx) => ({
      id: `network-${idx}`, description: "Probe a configured provider",
      async research() {
        if (unavailable) throw new OperationFailure({
          cause: "tool_unavailable", code: "OFFLINE", message: "Tool discovery temporarily unavailable", retryable: true,
        });
        return { available: true, reason: "Provider recovered" };
      },
      async execute() { return { found: true }; },
    })),
    verifier: { id: "fixture-proof", async check() { return { passed: true, facts: { accepted: true } }; },
    },
  });
  const { principal, task } = await submit(registry);
  await run(registry);
  const queued = await operationDetails(db, principal, task.id);
  assert.equal(queued.task.status, "queued");
  assert.equal(queued.task.operation_stage, "RECOVERING");
  assert.equal(queued.history.at(-1)?.event, "research_retry_scheduled");
  assert.equal(queued.history.filter(({ event }) => event === "approach_researched").length, 3);
  assert.equal(queued.history.filter(({ event }) => event === "attempt_started").length, 0);
  unavailable = false;
  await db.query("UPDATE tasks SET run_after = clock_timestamp() WHERE id = $1", [task.id]);
  await run(registry);
  assert.equal((await operationDetails(db, principal, task.id)).task.operation_stage, "VERIFIED_COMPLETE");
});

test("repository research discovers a scoped file and verifies its canonical Git blob", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Researcher", role: "Operator" });
  const quote = "The job queue uses transactional writes.";
  const body = Buffer.from(quote);
  const sha = createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
  const revision = "c".repeat(40);
  const repositories = [{ owner: "example", repository: "repository", revision }];
  const calls: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/trees/")) return Response.json({ truncated: false, tree: [
      { type: "blob", mode: "100644", path: "docs/queue.md", sha, size: body.length },
      { type: "blob", mode: "120000", path: "docs/queue-redirect.md", sha, size: 20 },
      { type: "blob", mode: "100644", path: "private/queue.md", sha, size: body.length },
    ] });
    if (url.endsWith("/docs/queue.md")) return new Response(quote);
    if (url.endsWith(`/blobs/${sha}`)) return Response.json({ encoding: "base64", content: body.toString("base64"), sha });
    return new Response(null, { status: 404 });
  };
  const grants = parseRepositoryCollections(JSON.stringify([{ tenantId: principal.tenantId, agentId: agent.id, id: "docs",
    sources: ["empty", "docs", "third"].map((directory) => ({ ...repositories[0], directory })) }]));
  const registry = new CapabilityRegistry().register(repositoryResearchCapability(grants, request));
  const { task } = await enqueueOperation(db, registry, principal, agent.id, { mode: "take_the_wheel",
    objective: "Check the queue behavior", capability: "research.repository.inspect", parameters: { collection: "docs", query: "queue documentation", quote } });
  await run(registry);
  const completed = await operationDetails(db, principal, task.id);
  assert.equal(completed.task.operation_stage, "VERIFIED_COMPLETE");
  assert.equal(completed.evidence?.approach, "repository-scope-2");
  assert.equal(completed.evidence?.facts.blob, sha);
  assert.deepEqual(calls.map((url) => new URL(url).hostname),
    ["api.github.com", "api.github.com", "raw.githubusercontent.com", "api.github.com"]);
});

test("a durable recurring grant dispatches one verified task across competing workers and honors pause", async () => {
  const { principal } = await tenant(db);
  const agent = await createAgent(db, principal, { name: "Recurring worker", role: "operator" });
  const registry = fixtureRegistry([async () => ({ inspected: true })], async () => ({ verified: true }));
  const recurring = { capability: "fixture", objective: "Recheck known work", mode: "take_the_wheel",
    parameters: {}, intervalSeconds: 60, idempotencyKey: "recurring-fixture" };
  const scheduled = await scheduleOperation(db, registry, principal, agent.id, recurring);
  assert.equal((await scheduleOperation(db, registry, principal, agent.id, recurring)).id, scheduled.id);
  await assert.rejects(scheduleOperation(db, registry, { ...principal, role: "operator" }, agent.id, recurring), { status: 403 });
  await Promise.all([dispatchDueOperation(db, registry), dispatchDueOperation(db, registry)]);
  await db.query("UPDATE operation_schedules SET next_run_at = now() WHERE id = $1", [scheduled.id]);
  await dispatchDueOperation(db, registry);
  assert.equal(Number((await db.query("SELECT count(*) AS n FROM tasks WHERE agent_id = $1", [agent.id])).rows[0].n), 1);
  await pauseOperationSchedule(db, principal, scheduled.id);
  await run(registry);
  const recorded = (await operationSchedules(db, principal, agent.id))[0];
  assert.ok(recorded?.last_task_id);
  assert.equal((await operationDetails(db, principal, recorded.last_task_id)).task.operation_stage, "VERIFIED_COMPLETE");
  assert.equal(Number((await db.query("SELECT count(*) AS n FROM tasks WHERE agent_id = $1", [agent.id])).rows[0].n), 1);
});
