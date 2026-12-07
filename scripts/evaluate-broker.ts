/** Exercises the kernel against an isolated instance of the existing execution broker. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAgent, changeAgentModel } from "../src/agents/agents.ts";
import { claimNext, recoverExpiredLeases } from "../src/execution/tasks.ts";
import { Worker } from "../src/execution/worker.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { assignOperation, enqueueOperation, operationDetails, operationSchedules, pauseOperationSchedule, promoteOperationProcedure, scheduleOperation } from "../src/operations/kernel.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const checkout = process.env.AVRAXE_BROKER_CHECKOUT ?? fileURLToPath(new URL("../", import.meta.url));
const load = (file: string) => import(pathToFileURL(join(checkout, "src/sandbox", file)).href);
const [{ Broker }, { Docker }, { DEFAULT_POLICY }] = await Promise.all([load("broker.ts"), load("docker.ts"), load("policy.ts")]);
const project = "avraxe-eval-" + randomBytes(6).toString("hex");
const token = randomBytes(32).toString("hex");
const browserTenants: Record<string, unknown> = {};
const broker = new Broker({
  docker: new Docker({ socketPath: "/var/run/docker.sock" }), token, project, policy: () => ({ ...DEFAULT_POLICY, tenants: browserTenants }),
  sandboxUser: "10002:10002", runtime: null, egressVolume: null, egressKey: null, secretsDir: null,
  auditDir: null, auditRetentionDays: 1, log: () => {},
});
const server: Server = broker.server();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address !== "string");
const url = `http://127.0.0.1:${address.port}`;
const { db, drop } = await testDatabase();
try {
  const { principal } = await tenant(db, "Broker evaluation");
  const agent = await createAgent(db, principal, { name: "Operator", role: "Artifact writer" });
  const delegate = await createAgent(db, principal, { name: "Delegate", role: "Evidence reviewer" });
  const target = { tenantId: principal.tenantId, agentId: agent.id, id: "report", workspace: "isolation-fixture", file: "report.txt" };
  browserTenants[principal.tenantId] = { profiles: ["shell", "browser"] };
  const pgvector = { owner: "pgvector", repository: "pgvector", revision: "2627c5ff775ae6d7aef0c430121ccf857842d2f2" };
  const registry = createCapabilityRegistry({
    workspace: { url, token, grants: [], artifactGrants: [target] },
    browserPages: JSON.stringify([{ tenantId: principal.tenantId, agentId: agent.id,
      target: "example", url: "https://www.iana.org/help/example-domains", selector: "h1" }]),
    githubSearchGrants: JSON.stringify([{ tenantId: principal.tenantId, agentId: delegate.id, owner: "pgvector" }]),
    repositoryCollections: JSON.stringify([{ tenantId: principal.tenantId, agentId: delegate.id, id: "vector-docs",
      sources: [{ ...pgvector, directory: "src" }, pgvector, { ...pgvector, directory: "sql" }] }]),
  });
  const runtime = new RuntimeRegistry();
  const options = { db, registry: runtime, capabilities: registry, log: () => {} };
  const content = "A reproducible broker evaluation artifact.\n";
  const expected = createHash("sha256").update(content).digest("hex");
  const request = { capability: "workspace.artifact.create", objective: "Write and verify a report", mode: "take_the_wheel",
    idempotencyKey: "first-artifact", parameters: { target: "report", content } };
  const start = performance.now();
  const { task } = await assignOperation(db, registry, principal, request);
  assert.equal(task.agent_id, agent.id);

  const abandoned = await claimNext(db, "interrupted-worker", 30_000);
  assert.equal(abandoned?.id, task.id);
  await db.query("UPDATE tasks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1", [task.id]);
  assert.deepEqual(await recoverExpiredLeases(db), [{ id: task.id, status: "queued" }]);
  await changeAgentModel(db, principal, agent.id, { model: "evaluation-model-after-restart" });

  const successor = new Worker({ ...options, workerId: "successor" });
  assert.equal(await successor.tick(), true);
  await successor.drain();
  const result = await operationDetails(db, principal, task.id);
  assert.equal(result.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(result.history));
  assert.equal(result.evidence?.facts.sha256, expected);
  const elapsed = performance.now() - start;

  const procedure = await promoteOperationProcedure(db, principal, task.id);
  const followup = await enqueueOperation(db, registry, principal, delegate.id, {
    capability: "memory.capture", objective: "Record handoff after verified file creation", mode: "take_the_wheel",
    parameters: { content: "The artifact passed broker verification", source: "evaluation" }, dependsOn: [task.id],
  });
  const second = await assignOperation(db, registry, principal, { ...request, idempotencyKey: "next-artifact" });
  while (await successor.tick()) await successor.drain();
  const followupResult = await operationDetails(db, principal, followup.task.id);
  const secondResult = await operationDetails(db, principal, second.task.id);
  assert.equal(followupResult.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(followupResult.history));
  assert.equal(secondResult.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(secondResult.history));
  assert.equal(secondResult.history.find(({ event }) => event === "attempt_started")?.approach, result.evidence?.approach);

  const search = await enqueueOperation(db, registry, principal, delegate.id, {
    capability: "web.github.search", objective: "Discover the upstream pgvector repository", mode: "take_the_wheel",
    parameters: { owner: "pgvector", query: "pgvector" }, dependsOn: [followup.task.id],
  });
  const { task: research } = await enqueueOperation(db, registry, principal, delegate.id, {
    capability: "research.repository.inspect", objective: "Determine the default nearest-neighbor search behavior",
    mode: "take_the_wheel", dependsOn: [search.task.id], parameters: { collection: "vector-docs",
      query: "pgvector readme nearest neighbor", quote: "By default, pgvector performs exact nearest neighbor search" },
  });
  while (await successor.tick()) await successor.drain();
  const discovery = await operationDetails(db, principal, search.task.id);
  assert.equal(discovery.evidence?.facts.repository, "pgvector/pgvector", JSON.stringify(discovery.history));
  const finding = await operationDetails(db, principal, research.id);
  assert.equal(finding.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(finding.history));
  assert.equal(finding.evidence?.verifier, "canonical-git-blob");
  assert.equal(finding.history.find(({ event }) => event === "attempt_failed")?.detail.code, "REPOSITORY_EVIDENCE_NOT_FOUND");

  // The broker still knows this session, but its disposable container has stopped.
  // The kernel must learn from the actual command error and use another tool.
  const priorSession = String(result.evidence!.facts.sessionId);
  const container = execFileSync("docker", ["ps", "-q", "--filter", `label=avraxe.sandbox.project=${project}`,
    "--filter", `label=avraxe.sandbox.session=${priorSession}`], { encoding: "utf8" }).trim();
  assert.match(container, /^[a-f0-9]{12}$/);
  execFileSync("docker", ["stop", container]);

  const inspect = async (tool: "shell" | "browser") => {
    const { task: inspection } = await enqueueOperation(db, registry, principal, agent.id, {
      mode: "take_the_wheel", objective: `Independently inspect the artifact with ${tool}`,
      capability: `workspace.${tool}.inspect`, parameters: { target: "report", artifactOperationId: task.id }, dependsOn: [task.id],
    });
    while (await successor.tick()) await successor.drain();
    const view = await operationDetails(db, principal, inspection.id);
    assert.equal(view.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(view.history));
    assert.equal(view.evidence?.verifier, "independent-broker-artifact-read");
    assert.equal(view.evidence?.facts.sha256, expected);
    assert.equal(typeof view.evidence?.facts.auditId, "string");
    return view;
  };
  const shellInspection = await inspect("shell");
  const browserInspection = await inspect("browser");
  assert.equal(shellInspection.history.filter(({ event }) => event === "approach_researched").length, 3);
  assert.equal(shellInspection.history.filter(({ event }) => event === "attempt_started").length, 2);
  assert.equal(shellInspection.evidence?.approach, "fresh-alternate-tool");

  const publicPage = await enqueueOperation(db, registry, principal, agent.id, {
    capability: "web.browser.quote", objective: "Navigate the public example page and verify the heading",
    mode: "take_the_wheel", parameters: { target: "example", quote: "Example Domains" }, dependsOn: [task.id],
  });
  while (await successor.tick()) await successor.drain();
  const publicPageResult = await operationDetails(db, principal, publicPage.task.id);
  assert.equal(publicPageResult.evidence?.verifier, "fresh-public-source-read", JSON.stringify(publicPageResult.history));

  const scheduled = await scheduleOperation(db, registry, principal, delegate.id, {
    capability: "memory.verify", objective: "Proactively verify the historical handoff",
    mode: "take_the_wheel", intervalSeconds: 60, idempotencyKey: "monitor-handoff",
    parameters: { content: "The artifact passed broker verification", source: "evaluation" },
  });
  while (await successor.tick()) await successor.drain();
  const recurrence = (await operationSchedules(db, principal, delegate.id)).find((item) => item.id === scheduled.id);
  assert.ok(recurrence?.last_task_id);
  const scheduledTask = await operationDetails(db, principal, recurrence.last_task_id);
  assert.equal(scheduledTask.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(scheduledTask.history));
  await pauseOperationSchedule(db, principal, scheduled.id);

  const failedService = createServer((req, res) => {
    if (req.url === "/liveness") return res.writeHead(204).end();
    if (req.url === "/acceptance") return res.writeHead(200, { "content-type": "application/json" }).end('{"ok":false}');
    res.writeHead(503).end();
  }).listen(0, "127.0.0.1");
  await once(failedService, "listening");
  let diagnostic;
  try {
    const serviceAddress = failedService.address();
    assert.ok(serviceAddress && typeof serviceAddress !== "string");
    const serviceOrigin = `http://127.0.0.1:${serviceAddress.port}`;
    const healthRegistry = createCapabilityRegistry({ healthTargets: JSON.stringify([{
      tenantId: principal.tenantId, agentId: delegate.id, id: "degraded",
      liveness: serviceOrigin + "/liveness", readiness: serviceOrigin + "/readiness",
      status: serviceOrigin + "/status", acceptance: serviceOrigin + "/acceptance",
    }]) });
    const diagnosis = await enqueueOperation(db, healthRegistry, principal, delegate.id, {
      mode: "take_the_wheel", capability: "http.health", objective: "Verify service availability", parameters: { target: "degraded" },
    });
    const diagnostician = new Worker({ ...options, capabilities: healthRegistry, workerId: "diagnostic-worker" });
    while (await diagnostician.tick()) await diagnostician.drain();
    const state = await operationDetails(db, principal, diagnosis.task.id);
    assert.equal(state.task.operation_stage, "BLOCKED");
    assert.equal(state.evidence, null);
    diagnostic = state.history.filter(({ event }) => event === "attempt_failed").map(({ detail }) => detail.code);
    assert.deepEqual(diagnostic, ["HEALTH_ASSERTION_FAILED", "PROBE_HTTP_503", "PROBE_HTTP_503"]);
  } finally {
    await new Promise<void>((resolve) => failedService.close(() => resolve()));
  }

  const isolatedService = project + "-service";
  const fixture = String.raw`
    const {createServer} = require("node:http");
    const {readFileSync, writeFileSync, renameSync} = require("node:fs");
    const config = "/tmp/application-state";
    writeFileSync(config, "broken");
    createServer((req, res) => {
      if (req.method === "HEAD" && req.url === "/liveness") return res.writeHead(204).end();
      const healthy = readFileSync(config, "utf8") === "ready";
      if (req.method === "GET" && req.url === "/acceptance") return res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({ok:healthy}));
      if (req.method === "GET" && ["/status", "/readiness"].includes(req.url)) return res.writeHead(healthy ? 204 : 503).end();
      if (req.method === "POST" && /^[a-f0-9-]{36}$/.test(req.headers["idempotency-key"] ?? "")) {
        if (req.url === "/restore") return res.writeHead(503).end();
        if (req.url === "/reconcile") {
          if (!healthy) { writeFileSync(config + ".new", "ready"); renameSync(config + ".new", config); }
          return res.writeHead(204).end();
        }
      }
      res.writeHead(404).end();
    }).listen(18080, "0.0.0.0");
  `;
  execFileSync("docker", ["run", "-d", "--rm", "--pull=never", "--name", isolatedService,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--user", "10002:10002",
    "--memory", "128m", "--tmpfs", "/tmp:rw,nosuid,nodev,size=2m", "-p", "127.0.0.1::18080",
    process.env.AVRAXE_REPAIR_FIXTURE_IMAGE ?? "node:22-bookworm-slim", "node", "-e", fixture], { encoding: "utf8" });
  let repairEvidence;
  let repairAttempts;
  try {
    const serviceUrl = "http://" + execFileSync("docker", ["port", isolatedService, "18080/tcp"], { encoding: "utf8" }).trim();
    for (let attempt = 0; attempt < 20; attempt++) {
      const readiness = await fetch(serviceUrl + "/readiness").catch(() => null);
      if (readiness?.status === 503) break;
      if (attempt === 19) throw new Error("The isolated broken service did not start");
      await delay(150);
    }
    const repairRegistry = createCapabilityRegistry({ healthTargets: JSON.stringify([{
      tenantId: principal.tenantId, agentId: delegate.id, id: "repair-fixture", liveness: serviceUrl + "/liveness",
      readiness: serviceUrl + "/readiness", status: serviceUrl + "/status", acceptance: serviceUrl + "/acceptance",
      repair: { restore: serviceUrl + "/restore", reconcile: serviceUrl + "/reconcile" },
    }]) });
    const repair = await enqueueOperation(db, repairRegistry, principal, delegate.id, {
      mode: "take_the_wheel", capability: "http.repair", objective: "Restore configuration in the deliberately broken disposable service",
      parameters: { target: "repair-fixture" },
    });
    const repairWorker = new Worker({ ...options, capabilities: repairRegistry, workerId: "repair-worker" });
    while (await repairWorker.tick()) await repairWorker.drain();
    const repaired = await operationDetails(db, principal, repair.task.id);
    assert.equal(repaired.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(repaired.history));
    assert.equal(repaired.evidence?.approach, "reconcile");
    assert.equal((await fetch(serviceUrl + "/readiness")).status, 204);
    repairEvidence = repaired.evidence;
    repairAttempts = repaired.history.filter(({ event }) => event === "attempt_started").map(({ approach }) => approach);
    assert.deepEqual(repairAttempts, ["confirm-existing-health", "restore", "reconcile"]);
  } finally {
    execFileSync("docker", ["rm", "-f", isolatedService], { encoding: "utf8" });
  }

  console.log(JSON.stringify({ operations: { completed: 10, submitted: 11, independentlyVerified: 10, correctlyRejected: 1 },
    interruptedClaims: { recovered: 1, total: 1 }, elapsedMsToFirstArtifact: Math.round(elapsed),
    repairEvidence, repairAttempts, shellVerification: shellInspection.evidence, browserVerification: browserInspection.evidence, unhealthyServiceFailureCodes: diagnostic, repositoryVerifier: finding.evidence?.verifier, searchVerifier: discovery.evidence?.verifier,
    recurrenceVerifier: scheduledTask.evidence?.verifier, publicBrowserVerifier: publicPageResult.evidence?.verifier, procedureId: procedure.id, followupStrategy: secondResult.evidence?.approach,
    runtimeIdentityPersistedAcrossModelChange: result.task.agent_id === agent.id }, null, 2));
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  try {
    for (const object of ["container", "volume"]) {
      const names = execFileSync("docker", [object, "ls", "-q", "--filter", `label=avraxe.sandbox.project=${project}`,
        ...(object === "container" ? ["-a"] : [])], { encoding: "utf8" }).trim().split(/\s+/).filter(Boolean);
      if (names.length) execFileSync("docker", [object, "rm", ...(object === "container" ? ["-f"] : []), ...names]);
    }
  } finally {
    await drop();
  }
}
