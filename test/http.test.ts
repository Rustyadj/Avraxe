import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { testDatabase, tenant } from "./helpers.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import type { Db } from "../src/db/pool.ts";
import { createApp } from "../src/http/app.ts";
import { Worker } from "../src/execution/worker.ts";

let db: Db;
let drop: () => Promise<void>;
let server: Server;
let worker: Worker;
let base: string;
const fake = fakeRuntime({}, async (r) => ({ text: "answer to: " + r.messages.at(-1)!.content.split("Request:\n").at(-1), actualModel: "m" }));

before(async () => {
  ({ db, drop } = await testDatabase());
  server = createApp({ db, registry: fake.registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 5_000, log: () => undefined });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  worker = new Worker({ db, registry: fake.registry, workerId: "http-test", pollMs: 50, log: () => undefined });
  await worker.start();
});
after(async () => {
  await worker.stop(1_000);
  await new Promise((r) => server.close(r));
  await drop();
});

const call = async (token: string | null, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any, headers: res.headers };
};

test("health is public; the API requires a valid token", async () => {
  assert.equal((await call(null, "GET", "/healthz")).status, 200);
  assert.equal((await call(null, "GET", "/readyz")).status, 200);
  assert.equal((await call(null, "GET", "/api/agents")).status, 401);
  assert.equal((await call("avx_" + "A".repeat(43), "GET", "/api/agents")).status, 401);
  const page = await fetch(base + "/");
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
});

test("console flow end to end: agent, memory, correction, graph, recall, durable chat", async () => {
  const { token } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Lisa", role: "Research" })).json;
  const path = `/api/agents/${agent.id}`;
  const m = await call(token, "POST", path + "/memory", { content: "Office is in Leeds", source: "owner", validFrom: "2020-01-01T00:00:00Z" });
  assert.equal(m.status, 201);
  const c = await call(token, "POST", `${path}/memory/${m.json.id}/correct`, { content: "Office is in York", source: "lease", reason: "Moved", validFrom: "2024-01-01T00:00:00Z" });
  assert.equal(c.status, 201);

  const then = await call(token, "GET", `${path}/memory?validAt=2022-06-01T00:00:00Z`);
  assert.deepEqual(then.json.map((x: any) => x.content), ["Office is in Leeds"]);
  const known = await call(token, "GET", `${path}/memory?knownAt=${encodeURIComponent(m.json.recorded_from)}`);
  assert.deepEqual(known.json.map((x: any) => x.content), ["Office is in Leeds"], "a JSON timestamp addresses the exact recorded instant");

  const graph = (await call(token, "GET", path + "/graph")).json;
  assert.ok(graph.edges.some((e: any) => e.from === m.json.id && e.to === c.json.id));
  assert.equal((await call(token, "GET", path + "/history")).json.length, 3);

  const recall = (await call(token, "POST", path + "/recall", { query: "where is the office" })).json;
  assert.equal(recall.mode, "lexical");
  assert.equal(recall.results[0].memory.id, c.json.id);

  const chat = await call(token, "POST", path + "/chat", { message: "Where is the office?", idempotencyKey: "chat-1" });
  assert.equal(chat.status, 200, JSON.stringify(chat.json));
  assert.equal(chat.json.answer, "answer to: Where is the office?");
  assert.deepEqual(chat.json.injected, [c.json.id]);
  const task = await call(token, "GET", `/api/tasks/${chat.json.taskId}`);
  assert.equal(task.json.status, "succeeded");

  const events = (await call(token, "GET", "/api/events?after=0:0")).json;
  assert.ok(events.some((e: any) => e.topic === "task.succeeded" && e.aggregate_id === chat.json.taskId));
});

test("roles: viewers read but cannot write; owners manage principals; revocation is immediate", async () => {
  const owner = await tenant(db);
  const viewer = await call(owner.token, "POST", "/api/principals", { name: "Auditor", role: "viewer" });
  assert.equal(viewer.status, 201);
  assert.equal((await call(viewer.json.token, "GET", "/api/agents")).status, 200);
  assert.equal((await call(viewer.json.token, "POST", "/api/agents", { name: "X", role: "Y" })).status, 403);
  assert.equal((await call(viewer.json.token, "POST", "/api/principals", { name: "Z", role: "owner" })).status, 403);
  assert.equal((await call(owner.token, "POST", `/api/principals/${viewer.json.principalId}/revoke`)).json.revoked, 1);
  assert.equal((await call(viewer.json.token, "GET", "/api/agents")).status, 401);
});

test("cross-tenant access is indistinguishable from absence; bad input is a 4xx without internals", async () => {
  const a = await tenant(db, "A");
  const b = await tenant(db, "B");
  const agent = (await call(a.token, "POST", "/api/agents", { name: "Private", role: "R" })).json;
  assert.equal((await call(b.token, "GET", `/api/agents/${agent.id}`)).status, 404);
  assert.equal((await call(b.token, "GET", `/api/agents/${agent.id}/memory`)).status, 404);
  assert.equal((await call(b.token, "POST", `/api/agents/${agent.id}/chat`, { message: "leak?" })).status, 404);
  assert.equal((await call(a.token, "GET", "/api/agents/not-a-uuid")).status, 404);
  assert.equal((await call(a.token, "POST", "/api/agents", { name: "" })).status, 400);
  assert.equal((await call(a.token, "GET", `/api/agents/${agent.id}/memory?validAt=garbage`)).status, 400);
  const raw = await fetch(base + "/api/agents", { method: "POST", headers: { Authorization: "Bearer " + a.token, "Content-Type": "application/json" }, body: "{not json" });
  assert.equal(raw.status, 400);
  const big = await fetch(base + "/api/agents", { method: "POST", headers: { Authorization: "Bearer " + a.token, "Content-Type": "application/json" }, body: JSON.stringify({ name: "x".repeat(70_000) }) });
  assert.equal(big.status, 413);
});
