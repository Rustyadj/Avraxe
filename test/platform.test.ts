import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { Db } from "../src/db/pool.ts";
import { configureAgent, createAgent } from "../src/agents/agents.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { createApp } from "../src/http/app.ts";
import { observe } from "../src/memory/memory.ts";
import { launchPendingObjective } from "../src/integrations/native-command.ts";
import { telnyxFromEnv } from "../src/communications/telnyx.ts";
import { tenant, testDatabase } from "./helpers.ts";
import type { WorkstationProvider } from "../src/workstations/workstations.ts";
import { processIngestion } from "../src/cognition/ingestion.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop());

async function fixture(workstations?: WorkstationProvider, telnyx?: ReturnType<typeof telnyxFromEnv>, voice?: import("../src/communications/voice.ts").VoiceProvider) {
  const app = createApp({ db, registry: new RuntimeRegistry(), workstations, telnyx, voice, embedder: null, vectorMaxDistance: .35, chatWaitMs: 100, log() {} });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const address = app.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  return {
    origin, close: () => new Promise<void>((r) => app.close(() => r())),
    call(path: string, token: string, method = "GET", body?: object, signal?: AbortSignal) {
      return fetch(origin + "/api/" + path, { method, signal, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body) });
    },
  };
}

test("owner provisions an agent, witnesses a workstation, streams and cancels under tenant scope", async () => {
  const owner = await tenant(db), other = await tenant(db);
  let closed = 0;
  let aborted = false;
  const provider: WorkstationProvider = {
    id: "container",
    async open(scope) {
      return { ...scope, sessionId: crypto.randomUUID(), network: "none", expiresAt: "", lastUsedAt: "", createdAt: "",
        limits: { memoryMb: 512, cpus: 1, pids: 128 }, recovered: false, overQuota: false, busy: false };
    },
    async probe() {},
    async close() { await delay(50); closed++; },
    async run(_scope, _id, command, output, signal) {
      if (command === "true") return { exitCode: 0 };
      output({ type: "output", stream: "stdout", data: "fixture started" });
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
      return { exitCode: null };
    },
  };
  const server = await fixture(provider);
  try {
    const created = await server.call("agents", owner.token, "POST", { name: "Atlas", role: "Operator", runtime: "codex", model: "pinned-native-model" });
    assert.equal(created.status, 201);
    const agent = await created.json();
    const path = "agents/" + agent.id;
    assert.equal((await server.call(path, other.token)).status, 404);
    const token = await createPrincipal(db, owner.principal, { name: "Operator", role: "operator", agentId: agent.id });
    assert.equal((await server.call(path + "/workstation", token.token, "POST", {})).status, 403);
    assert.equal((await server.call(path + "/workstation", owner.token, "POST", { provider: "vm" })).status, 503);
    const workstation = await server.call(path + "/workstation", owner.token, "POST", { profile: "shell" });
    assert.equal(workstation.status, 201);
    assert.equal((await workstation.json()).workspace, "agent-" + agent.id.replaceAll("-", ""));
    assert.equal((await server.call(path + "/workstation/terminal", token.token, "POST", { command: "pwd" })).status, 403);
    const controller = new AbortController();
    const stream = await server.call(path + "/workstation/terminal", owner.token, "POST", { command: "pwd" }, controller.signal);
    assert.match(Buffer.from((await stream.body!.getReader().read()).value!).toString(), /fixture started/);
    assert.equal((await server.call(path + "/workstation/terminal", owner.token, "POST", { command: "pwd" })).status, 409);
    controller.abort();
    for (let i = 0; i < 40 && closed !== 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(aborted, true);
    assert.equal(closed, 2);
    for (let i = 0; i < 2; i++) {
      const finished = await server.call(path + "/workstation/terminal", owner.token, "POST", { command: "true" });
      assert.equal(finished.status, 200);
      await finished.text();
    }
    assert.equal(closed, 4);
    assert.equal((await server.call(path, owner.token, "PATCH", { runtime: "claude" })).status, 400);
    const updated = await server.call(path, owner.token, "PATCH", { personality: "Precise", communications: { channel: "sms" } });
    assert.equal((await updated.json()).personality, "Precise");
    const credentialDir = await mkdtemp(join(tmpdir(), "avraxe-launcher-test-"));
    try {
      const file = join(credentialDir, "token");
      await writeFile(file, JSON.stringify(token), { mode: 0o400 });
      assert.equal(await launchPendingObjective("codex", { AVRAXE_API_URL: server.origin, AVRAXE_AGENT_TOKEN_FILE: file }), null);
    } finally {
      await rm(credentialDir, { recursive: true, force: true });
    }
  } finally { await server.close(); }
});

test("Git records only the current canonical projection and keeps tenant scope", async () => {
  const owner = await tenant(db), outsider = await tenant(db);
  const agent = await createAgent(db, owner.principal, { name: "Knowledge", role: "Operator" });
  const path = "agents/" + agent.id + "/knowledge";
  const server = await fixture();
  try {
    assert.equal((await server.call(path + "/projection?project=guide", outsider.token)).status, 404);
    const projection = await (await server.call(path + "/projection?project=guide", owner.token)).json();
    const body = { project: "guide", revision: "a".repeat(40), digest: projection.digest, file: { path: "AGENTS.md", content: projection.content } };
    assert.equal((await server.call(path + "/revisions", owner.token, "POST", { ...body, digest: "incorrect" })).status, 400);
    assert.equal((await server.call(path + "/revisions", owner.token, "POST", body)).status, 201);
    assert.equal((await (await server.call(path + "/revisions", owner.token)).json()).length, 1);
    await observe(db, owner.principal, agent.id, { content: "Project fact", source: "fixture" });
    assert.equal((await server.call(path + "/revisions", outsider.token)).status, 404);
    const section = "The guide test fixture reads from the local archive.";
    const incoming = { ...body, digest: createHash("sha256").update(section).digest("hex"),
      file: { path: ".avraxe/knowledge.md", content: section } };
    const results = await Promise.all([0, 1].map(() => server.call(path + "/imports", owner.token, "POST", incoming)));
    assert.ok(results.every(({ status }) => status === 202));
    const [first, second] = await Promise.all(results.map((result) => result.json()));
    assert.equal(first.ingestionId, second.ingestionId);
    assert.equal((await server.call(path + "/imports", outsider.token, "POST", incoming)).status, 404);
    const changed = "A different claim from the same commit.";
    assert.equal((await server.call(path + "/imports", owner.token, "POST", {
      ...incoming, digest: createHash("sha256").update(changed).digest("hex"), file: { ...incoming.file, content: changed },
    })).status, 409);
    await processIngestion(db);
    const [receipt] = await (await server.call(path + "/imports", owner.token)).json();
    assert.equal(receipt.status, "promoted");
    const { rows } = await db.query("SELECT project_key,origin_trust,epistemic FROM memory_versions WHERE id=$1", [receipt.memoryIds[0]]);
    assert.deepEqual(rows, [{ project_key: "guide", origin_trust: "external", epistemic: "observation" }]);
  } finally { await server.close(); }
});

test("graphical workstations require owner authority, a browser workspace, and bounded input", async () => {
  const owner = await tenant(db), other = await tenant(db);
  const agent = await createAgent(db, owner.principal, { name: "Desktop operator", role: "Operator" });
  const scoped = await createPrincipal(db, owner.principal, { name: "Bound viewer", role: "viewer", agentId: agent.id });
  const sessionId = crypto.randomUUID();
  const seen: unknown[] = [];
  const server = await fixture({
    id: "container",
    async open() { throw new Error("unexpected open"); },
    async close() {},
    async probe() {},
    async run() { throw new Error("unexpected terminal"); },
    async desktop(scope, action) {
      assert.equal(scope.tenantId, owner.principal.tenantId);
      assert.equal(scope.agentId, agent.id);
      seen.push(action);
      return action.kind === "frame" ? { frame: "image", width: 1024, height: 768, sessionId } : null;
    },
  });
  const path = `agents/${agent.id}/workstation/desktop`;
  try {
    assert.equal((await server.call(path, owner.token)).status, 404);
    await db.query(`INSERT INTO agent_workstations(tenant_id,agent_id,provider,profile,workspace,verified_at)
      VALUES($1,$2,'container','browser',$3,clock_timestamp())`, [owner.principal.tenantId, agent.id, "agent-" + agent.id.replaceAll("-", "")]);
    assert.equal((await server.call(path, other.token)).status, 404);
    assert.equal((await server.call(path, scoped.token)).status, 403);
    assert.deepEqual(await (await server.call(path, owner.token)).json(), { frame: "image", width: 1024, height: 768, sessionId });
    assert.equal((await server.call(path, owner.token, "POST", { kind: "key", key: "ctrl+--help", sessionId })).status, 400);
    assert.equal((await server.call(path, owner.token, "POST", { kind: "click", x: 1024, y: 0, button: 1, sessionId })).status, 400);
    const input = { kind: "text", value: " ", sessionId };
    assert.equal((await server.call(path, owner.token, "POST", input)).status, 200);
    assert.deepEqual(seen, [{ kind: "frame" }, input]);
  } finally { await server.close(); }
});

test("Telnyx verifies raw bytes, rejects stale signatures, deduplicates delivery and scopes history", async () => {
  const owner = await tenant(db), other = await tenant(db);
  const agent = await createAgent(db, owner.principal, { name: "Messages", role: "Operator" });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const number = "+12025550118";
  const telnyx = telnyxFromEnv({ AVRAXE_TELNYX_PUBLIC_KEY: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64"),
    AVRAXE_TELNYX_ROUTES: JSON.stringify([{ tenantId: owner.principal.tenantId, agentId: agent.id, number, rememberInbound: true }]) });
  const server = await fixture(undefined, telnyx);
  const payload = JSON.stringify({ data: { id: crypto.randomUUID(), event_type: "message.received",
    payload: { from: { phone_number: "+12025550119" }, to: [{ phone_number: number }], text: "Fixture SMS" } } });
  const post = (timestamp: string, signed: string, raw = payload) => fetch(server.origin + "/api/telephony/telnyx",
    { method: "POST", headers: { "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": signed }, body: raw });
  const now = String(Math.floor(Date.now() / 1000));
  const stamp = (time: string) => sign(null, Buffer.from(time + "|" + payload), privateKey).toString("base64");
  try {
    assert.equal((await post(now, stamp(now), payload + " ")).status, 403);
    const stale = String(Number(now) - 301);
    assert.equal((await post(stale, stamp(stale))).status, 403);
    assert.equal((await post(now, stamp(now))).status, 200);
    assert.equal((await post(now, stamp(now))).status, 200);
    assert.equal((await server.call("agents/" + agent.id + "/communications", other.token)).status, 404);
    const status = await (await server.call("agents/" + agent.id + "/communications", owner.token)).json();
    assert.equal(status.events.length, 1);
    assert.equal(status.events[0].content, "Fixture SMS");
    assert.equal(status.outboundConfigured, false);
  } finally { await server.close(); }
});

test("voice routes use agent preferences and only synthesize scoped completed replies", async () => {
  const owner = await tenant(db), other = await tenant(db);
  const agent = await createAgent(db, owner.principal, { name: "Voice fixture", role: "Operator" });
  const sibling = await createAgent(db, owner.principal, { name: "Sibling voice fixture", role: "Operator" });
  await configureAgent(db, owner.principal, agent.id, { communications: { channel: "voice", voice: "fixture" } });
  const taskFor = async (id: string) => (await db.query<{ id: string }>(
    `INSERT INTO tasks (tenant_id,agent_id,kind,status,input,output,idempotency_key,runtime,requested_model,requested_by,finished_at,at_most_once)
     VALUES ($1,$2,'chat','succeeded','{}','{"answer":"Stored reply"}',gen_random_uuid()::text,'echo','echo',$3,now(),false) RETURNING id`,
    [owner.principal.tenantId,id,owner.principal.principalId])).rows[0]!.id;
  const server = await fixture(undefined, undefined, {
    async transcribe(audio, mime) {
      assert.equal(mime, "audio/webm");
      assert.equal(audio.toString(), "fixture");
      return "Transcript";
    },
    async speak(reply, voice) {
      assert.equal(reply, "Stored reply");
      assert.equal(voice, "fixture");
      return Buffer.from("fixture mp3");
    },
  });
  const path = "agents/" + agent.id + "/voice/";
  try {
    const audio = await fetch(server.origin + "/api/" + path + "transcribe", {
      method: "POST", headers: { authorization: "Bearer " + owner.token, "content-type": "audio/webm" }, body: "fixture",
    });
    assert.deepEqual(await audio.json(), { text: "Transcript" });
    const taskId = await taskFor(agent.id);
    assert.equal((await server.call(path + "speech", other.token, "POST", { taskId })).status, 404);
    assert.equal((await server.call(path + "speech", owner.token, "POST", { taskId: await taskFor(sibling.id) })).status, 404);
    const spoken = await server.call(path + "speech", owner.token, "POST", { taskId });
    assert.equal(spoken.status, 200);
    assert.equal(spoken.headers.get("content-type"), "audio/mpeg");
    assert.equal(await spoken.text(), "fixture mp3");
  } finally { await server.close(); }
});
