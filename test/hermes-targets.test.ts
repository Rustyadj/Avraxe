import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { testDatabase, tenant } from "./helpers.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import type { Db } from "../src/db/pool.ts";
import { createApp } from "../src/http/app.ts";
import { hermesTargetCheck } from "../src/agents/agents.ts";
import { bridgeHermesTargets } from "../src/runtimes/native-bridge.ts";

test("hermesTargetCheck accepts granted targets, rejects LLM names, and skips other runtimes", async () => {
  const check = hermesTargetCheck(async () => ["lisa", "nathan2"]);
  await check("hermes", "lisa");
  await check("codex", "gpt-6.2-sol");
  await check("openai-compatible", "Deepseek 4.1 Flash");
  await assert.rejects(check("hermes", "Deepseek 4.1 Flash"), (e: any) =>
    e.status === 400 && e.code === "HERMES_TARGET_NOT_GRANTED" && /lisa, nathan2/.test(e.message));
  await assert.rejects(check("hermes", null), (e: any) => e.code === "HERMES_TARGET_NOT_GRANTED");
});

test("hermesTargetCheck does not block when the bridge is unreachable", async () => {
  await hermesTargetCheck(async () => null)("hermes", "anything");
});

test("hermesTargetCheck explains when the bridge grants nothing", async () => {
  await assert.rejects(hermesTargetCheck(async () => [])("hermes", "lisa"), /grants no Hermes targets/);
});

test("bridgeHermesTargets reads /healthz, caches it, and reports null when unreachable", async () => {
  let calls = 0;
  const ok = (async () => { calls++; return new Response(JSON.stringify({ ok: true, hermes: ["lisa", "nathan2"] })); }) as typeof fetch;
  const targets = bridgeHermesTargets("http://bridge/healthz", ok, 60_000);
  assert.deepEqual(await targets(), ["lisa", "nathan2"]);
  assert.deepEqual(await targets(), ["lisa", "nathan2"]);
  assert.equal(calls, 1);
  const down = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  assert.equal(await bridgeHermesTargets("http://bridge/healthz", down)(), null);
  const bad = (async () => new Response("no", { status: 503 })) as typeof fetch;
  assert.equal(await bridgeHermesTargets("http://bridge/healthz", bad)(), null);
});

let db: Db;
let drop: () => Promise<void>;
let server: Server;
let base: string;

before(async () => {
  ({ db, drop } = await testDatabase());
  const fake = fakeRuntime({}, async () => ({ text: "ok", actualModel: "m" }));
  server = createApp({ db, registry: fake.registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 1_000, log: () => undefined,
    modelCheck: hermesTargetCheck(async () => ["lisa", "nathan2"]) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  if (server?.listening) await new Promise((r) => server.close(r));
  await drop?.();
});

const call = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

test("API: a Hermes agent's model must be a granted bridge target on create, model change and configure", async () => {
  const { token } = await tenant(db);
  const bad = await call(token, "POST", "/api/agents", { name: "Lisa", role: "Assistant", runtime: "hermes", model: "Deepseek 4.1 Flash" });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, "HERMES_TARGET_NOT_GRANTED");

  const agent = (await call(token, "POST", "/api/agents", { name: "Lisa", role: "Assistant", runtime: "hermes", model: "lisa" })).json;
  assert.equal(agent.model, "lisa");

  const change = await call(token, "PATCH", `/api/agents/${agent.id}/model`, { model: "Deepseek 4.1 Flash" });
  assert.equal(change.status, 400);
  assert.equal((await call(token, "PATCH", `/api/agents/${agent.id}/model`, { model: "nathan2" })).json.model, "nathan2");

  const configure = await call(token, "PATCH", `/api/agents/${agent.id}`, { model: "Deepseek 4.1 Flash" });
  assert.equal(configure.status, 400);
  // Renaming without touching the model is unaffected.
  assert.equal((await call(token, "PATCH", `/api/agents/${agent.id}`, { name: "Lisa (owner)" })).json.name, "Lisa (owner)");

  // Other runtimes keep free-form model names.
  const plain = await call(token, "POST", "/api/agents", { name: "Writer", role: "Drafts", model: "Deepseek 4.1 Flash" });
  assert.equal(plain.status, 201);
  const row = (await db.query("SELECT model FROM agents WHERE id = $1", [agent.id])).rows[0];
  assert.equal(row.model, "nathan2");
});
