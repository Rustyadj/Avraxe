/** Exercises the kernel against an isolated instance of the existing execution broker. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createAgent, changeAgentModel } from "../src/agents/agents.ts";
import { claimNext, recoverExpiredLeases } from "../src/execution/tasks.ts";
import { Worker } from "../src/execution/worker.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { assignOperation, enqueueOperation, operationDetails, promoteOperationProcedure } from "../src/operations/kernel.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const checkout = process.env.AVRAXE_BROKER_CHECKOUT;
if (!checkout) throw new Error("Set AVRAXE_BROKER_CHECKOUT to a disposable checkout of the infrastructure broker");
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

  const sessionId = result.evidence!.facts.sessionId;
  const filename = result.evidence!.facts.path;
  assert.equal(typeof sessionId, "string");
  assert.equal(typeof filename, "string");
  const check = await fetch(`${url}/v1/sessions/${sessionId}/exec`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ tenantId: principal.tenantId, argv: ["/usr/bin/sha256sum", `/workspace/${filename}`], timeoutMs: 2000, maxOutputBytes: 1024 }),
  });
  const shell = await check.json();
  assert.ok(check.ok);
  assert.equal(shell.exitCode, 0);
  assert.equal(shell.stdout.split(/\s+/)[0], expected);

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

  const { task: research } = await enqueueOperation(db, registry, principal, delegate.id, {
    capability: "research.repository.inspect", objective: "Determine the default nearest-neighbor search behavior",
    mode: "take_the_wheel", dependsOn: [followup.task.id], parameters: { collection: "vector-docs",
      query: "pgvector readme nearest neighbor", quote: "By default, pgvector performs exact nearest neighbor search" },
  });
  while (await successor.tick()) await successor.drain();
  const finding = await operationDetails(db, principal, research.id);
  assert.equal(finding.task.operation_stage, "VERIFIED_COMPLETE", JSON.stringify(finding.history));
  assert.equal(finding.evidence?.verifier, "canonical-git-blob");
  assert.equal(finding.history.find(({ event }) => event === "attempt_failed")?.detail.code, "REPOSITORY_EVIDENCE_NOT_FOUND");

  // Exercise the existing broker browser transport on an application fixture.
  // This scenario deliberately exercises the broker directly, outside the kernel.
  const browserSession = await broker.createSession({
    tenantId: principal.tenantId, agentId: agent.id, workspace: "browser-fixture", profile: "browser", network: "none", ttlSeconds: 300,
  });
  const browserSource = `
    import { chromium } from "playwright";
    const browser = await chromium.launch({ args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.setContent('<form><label>Project <input required></label><button>Save</button></form><output></output>' +
        '<script>document.querySelector("form").onsubmit = e => { e.preventDefault(); document.querySelector("output").textContent = e.target.querySelector("input").value; };</script>');
      await page.getByLabel("Project").fill("Broker acceptance");
      await page.getByRole("button", { name: "Save" }).click();
      console.log(await page.locator("output").textContent());
    } finally { await browser.close(); }
  `;
  const browserReply = await fetch(`${url}/v1/sessions/${browserSession.sessionId}/exec`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ tenantId: principal.tenantId, argv: ["/usr/bin/node", "--input-type=module", "-e", browserSource],
      timeoutMs: 12000, maxOutputBytes: 4096 }),
  });
  const browserResult = await browserReply.json();
  assert.ok(browserReply.ok && browserResult.exitCode === 0, JSON.stringify(browserResult));
  assert.equal(browserResult.stdout.trim(), "Broker acceptance");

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

  console.log(JSON.stringify({ operations: { completed: 4, submitted: 5, independentlyVerified: 4, correctlyRejected: 1 },
    interruptedClaims: { recovered: 1, total: 1 }, elapsedMsToFirstArtifact: Math.round(elapsed),
    shellVerification: true, browserStepsVerified: 2, unhealthyServiceFailureCodes: diagnostic, repositoryVerifier: finding.evidence?.verifier, procedureId: procedure.id, followupStrategy: secondResult.evidence?.approach,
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
