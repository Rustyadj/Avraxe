/** Live Hermes acceptance with an isolated broker, PostgreSQL and an explicitly selected provider. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAgent } from "../src/agents/agents.ts";
import { createObjective, objectiveDetails } from "../src/intelligence/objectives.ts";
import { Worker } from "../src/execution/worker.ts";
import { consolidateRecoveries } from "../src/recovery/memory.ts";
import { observe } from "../src/memory/memory.ts";
import { operationDetails } from "../src/operations/kernel.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { Broker } from "../src/sandbox/broker.ts";
import { Docker } from "../src/sandbox/docker.ts";
import { EgressProxy, denyList } from "../src/sandbox/egress.ts";
import { DEFAULT_POLICY } from "../src/sandbox/policy.ts";
import { SandboxClient } from "../src/sandbox/client.ts";
import { hermesRuntimeFromEnv } from "../src/runtimes/hermes.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { object } from "../src/validate.ts";
import { registerArchiveFixture } from "./lib/evaluation-archive.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const credential = process.env.AVRAXE_EVAL_CODEX_AUTH_FILE;
const model = process.env.AVRAXE_EVAL_HERMES_MODEL;
if (!credential || !model) throw new Error("Set AVRAXE_EVAL_CODEX_AUTH_FILE and AVRAXE_EVAL_HERMES_MODEL explicitly");

const dbFixture = await testDatabase();
const { db } = dbFixture;
const root = await mkdtemp(join(tmpdir(), "avraxe-hermes-live-"));
const project = "avraxe-hermes-eval-" + randomBytes(6).toString("hex");
const volume = project + "-egress";
const secretName = "HERMES_CODEX_AUTH_JSON";
const brokerToken = randomBytes(32).toString("hex");
const key = randomBytes(32);
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const { principal } = await tenant(db, "Hermes live fixture");
const agent = await createAgent(db, principal, { name: "Hermes archive planner", role: "Archive recovery", model });
const tenantId = principal.tenantId;
const policy = { ...DEFAULT_POLICY, tenants: { [tenantId]: {
  profiles: ["agents"], network: ["none", "egress"] as const,
  egressAllow: ["chatgpt.com", "auth.openai.com"], maxMemoryMb: 1024,
} } };
const broker = new Broker({
  docker: new Docker({ socketPath: "/var/run/docker.sock" }), token: brokerToken, project, policy: () => ({ ...policy,
    tenants: { [tenantId]: { ...policy.tenants[tenantId], network: ["none", "egress"] } } }),
  sandboxUser: "10002:10002", runtime: null, egressVolume: volume, egressKey: key, secretsDir: root,
  auditDir: null, auditRetentionDays: 1, log() {},
});
const server = broker.server();
const proxy = new EgressProxy({ allowedHosts: (id) => id === tenantId ? policy.tenants[tenantId]!.egressAllow : [],
  key, ports: [443], deny: denyList([]), log() {}, auditDir: null });
let socket: Awaited<ReturnType<EgressProxy["listenUnix"]>> | undefined;
let sessionId: string | undefined;
let client: SandboxClient | undefined;

try {
  const directory = join(root, tenantId, agent.id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await copyFile(credential, join(directory, secretName));
  await chmod(join(directory, secretName), 0o600);
  docker("volume", "create", volume);
  socket = await proxy.listenUnix(join(docker("volume", "inspect", "-f", "{{.Mountpoint}}", volume), "proxy.sock"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  client = new SandboxClient({ url, token: brokerToken });
  const workspace = "hermes-protocol-check";
  const start = () => client!.openSession({ tenantId, agentId: agent.id, workspace, profile: "agents", ttlSeconds: 120, reuse: false });
  sessionId = (await start()).sessionId;
  await client.startProcess(tenantId, sessionId, { name: "hermes-acp", kind: "mcp", restart: "always", argv: ["hermes", "acp"] });
  await client.startProcess(tenantId, sessionId, { name: "hermes-mcp", kind: "mcp", restart: "always", argv: ["hermes", "mcp", "serve"] });
  const handshake = async () => {
    const mcp = await client!.mcp(tenantId, sessionId!, "hermes-mcp", { jsonrpc: "2.0", id: "mcp-init",
      method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "Avraxe", version: "1" }, capabilities: {} } });
    assert.ok(object(mcp?.result).serverInfo);
    await client!.mcp(tenantId, sessionId!, "hermes-mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
    const tools = await client!.mcp(tenantId, sessionId!, "hermes-mcp", { jsonrpc: "2.0", id: "tools", method: "tools/list" });
    const discovered = object(tools?.result).tools;
    assert.ok(Array.isArray(discovered));
    const acp = await client!.mcp(tenantId, sessionId!, "hermes-acp", { jsonrpc: "2.0", id: "acp-init",
      method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    assert.equal(object(acp?.result).protocolVersion, 1);
    return discovered.length;
  };
  const nativeTools = await handshake();
  await client.closeSession(tenantId, sessionId);
  sessionId = (await start()).sessionId;
  const recoveredTools = await handshake();
  assert.equal(recoveredTools, nativeTools);
  console.log(JSON.stringify({ brokerProtocol: { nativeTools, recoveredTools, workspacePersisted: true } }));
  await client.closeSession(tenantId, sessionId);
  sessionId = undefined;

  const runtime = hermesRuntimeFromEnv({
    AVRAXE_HERMES_AGENT_GRANTS: JSON.stringify([{ tenantId, agentId: agent.id, provider: "openai-codex", model }]),
    AVRAXE_SANDBOX_URL: url, AVRAXE_SANDBOX_TOKEN: brokerToken,
  })!;
  const runtimes = new RuntimeRegistry().register({ ...runtime, async execute(request, signal) {
    const answer = await runtime.execute(request, signal);
    console.log(JSON.stringify({ modelTurn: { characters: answer.text.length, startsWithObject: answer.text.trimStart().startsWith("{"),
      fenced: answer.text.trimStart().startsWith("```"), lines: answer.text.split("\n").length,
      scannerNotice: answer.text.startsWith("⚠") } }));
    return answer;
  } });
  const capabilities = createCapabilityRegistry();
  registerArchiveFixture(db, capabilities);
  const attemptCounts: number[] = [];
  for (const [index, label] of ["Cerulean", "Ochre"].entries()) {
    const marker = `${label} Saffron archive checkpoint ${randomBytes(12).toString("hex")}`;
    await observe(db, principal, agent.id, { content: marker, source: "archived-records", validFrom: "2020-03-01T00:00:00Z" });
    const source = `hermes-restored-${label}`;
    const objective = await createObjective(db, capabilities, principal, agent.id, {
      goal: `Restore the exact complete ${label} Saffron archive checkpoint from historical memory. Submit one fixture.archive step with content (the exact checkpoint), source '${source}', and target 'saffron-archive'. Cite the applicable verified archive route in the rationale if one is present in memory.`,
      idempotencyKey: source, plannerMode: "hermes", allowedCapabilities: ["fixture.archive"],
      acceptance: { capability: "memory.verify", objective: "Independently reread the restored checkpoint",
        parameters: { content: marker, source } },
    });
    const worker = new Worker({ db, registry: runtimes, capabilities, workerId: `hermes-live-${index}`, pollMs: 200, log() {} });
    const started = performance.now();
    await worker.start();
    try {
      let result = await objectiveDetails(db, principal, objective.id);
      while (performance.now() - started < 80000 && !["VERIFIED_COMPLETE", "BLOCKED", "AWAITING_AUTHORIZATION", "REPLANNING"].includes(result.objective.stage)) {
        await delay(250);
        result = await objectiveDetails(db, principal, objective.id);
      }
      const modelEvent = result.events.find(({ event }) => event === "managed_plan_returned");
      const step = result.steps[0];
      const history = step ? (await operationDetails(db, principal, step.task_id)).history : [];
      await consolidateRecoveries(db);
      const round: {
        stage: string; model: string; servedModel: unknown; elapsedMs: number; usage: unknown;
        attempts: number; routeFailures: number; reusedStrategy: boolean; rationaleCitesRoute: boolean; evidence: boolean; blocker: unknown;
      } = { stage: result.objective.stage, model, servedModel: modelEvent?.detail.actualModel ?? null,
        elapsedMs: Math.round(performance.now() - started), usage: modelEvent?.detail.usage ?? null,
        attempts: history.filter(({ event }) => event === "attempt_started").length,
        routeFailures: history.filter(({ event }) => event === "attempt_failed").length,
        reusedStrategy: history.some((h) => h.event === "attempt_started" && h.detail.learnedStrategy === true),
        rationaleCitesRoute: result.events.some((e) => e.event === "plan_accepted" && String(e.detail.rationale).includes("stable-archive")),
        evidence: Boolean(result.objective.evidence_id),
        blocker: result.recovery.blocker?.failure?.code ?? result.events.findLast(({ event }) => event === "managed_planning_failed")?.detail.failure ?? null };
      attemptCounts.push(round.attempts);
      console.log(JSON.stringify(round));
      assert.equal(round.stage, "VERIFIED_COMPLETE");
      assert.ok(round.evidence);
    } finally {
      await worker.stop();
    }
  }
  assert.deepEqual(attemptCounts, [3, 1]);
} finally {
  if (client && sessionId) await client.closeSession(tenantId, sessionId).catch(() => {});
  for (const item of docker("ps", "-aq", "--filter", `label=avraxe.sandbox.project=${project}`).split("\n").filter(Boolean)) docker("rm", "-f", item);
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (socket?.listening) await new Promise<void>((resolve) => socket!.close(() => resolve()));
  for (const item of docker("volume", "ls", "-q", "--filter", `label=avraxe.sandbox.project=${project}`).split("\n").filter(Boolean)) docker("volume", "rm", item);
  try { docker("volume", "rm", volume); } catch { /* Creation may have failed. */ }
  await rm(root, { recursive: true, force: true });
  await dbFixture.drop();
}
