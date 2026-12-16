import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { testDatabase, tenant } from "./helpers.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import type { Db } from "../src/db/pool.ts";
import { createApp } from "../src/http/app.ts";
import { changeEvents, snapshot } from "../src/lib/graph/timeline-model.ts";
import type { AgentKnowledgeGraph } from "../src/memory/knowledge-timeline.ts";

let db: Db;
let drop: () => Promise<void>;
let server: Server;
let base: string;

before(async () => {
  ({ db, drop } = await testDatabase());
  server = createApp({ db, registry: fakeRuntime().registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 1_000, log: () => undefined });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  if (server?.listening) await new Promise((r) => server.close(r));
  await drop?.();
});

const call = async (token: string, method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

test("the timeline graph carries lineage, entities, projects, provenance and contradictions within scope", async () => {
  const { token, principal } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Lisa", role: "Research" })).json.id;
  const sibling = (await call(token, "POST", "/api/agents", { name: "Other", role: "Research" })).json.id;
  const path = `/api/agents/${agent}`;
  const write = async (body: Record<string, unknown>) => {
    const r = await call(token, "POST", path + "/memory", body);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json;
  };

  const leeds = await write({ content: "Office is in Leeds", source: "owner", validFrom: "2020-01-01T00:00:00Z" });
  const york = (await call(token, "POST", `${path}/memory/${leeds.id}/correct`, {
    content: "Office is in York", source: "lease", reason: "Moved", validFrom: "2024-01-01T00:00:00Z",
  })).json;
  const hosted = await write({
    content: "Research Node is hosted in Oslo", source: "registry", validFrom: "2025-01-01T00:00:00Z",
    relationship: { subject: "Research Node", predicate: "hosted in", object: "city:oslo" },
  });
  await call(token, "POST", `${path}/memory/${hosted.id}/correct`, {
    content: "Research Node is hosted in Lima", source: "relocation", reason: "Relocated", relationshipObject: "city:lima",
  });
  const deploy = await write({ content: "Deploys are blue-green", source: "runbook", projectKey: "avraxe" });
  const shared = await write({ content: "Support hours are 9 to 5", source: "handbook", scope: "organization" });
  const online = await write({ content: "The queue is online", source: "probe" });
  await call(token, "POST", `/api/agents/${sibling}/memory`, { content: "Private to the other agent", source: "owner" });

  await db.query("INSERT INTO memory_dependencies (tenant_id, derived_id, source_id, relation) VALUES ($1, $2, $3, 'supports')",
    [principal.tenantId, online.id, deploy.id]);
  const [a, b] = [online.id, york.id].sort();
  await db.query(`INSERT INTO memory_contradictions (tenant_id, agent_id, memory_a, memory_b, detail)
    VALUES ($1, $2, $3, $4, '{"subject":"queue","attribute":"online"}')`, [principal.tenantId, agent, a, b]);

  const response = await call(token, "GET", path + "/graph/timeline");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const graph = response.json as AgentKnowledgeGraph;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const edge = (from: string, to: string) => graph.edges.find((e) => e.from === from && e.to === to);

  assert.equal(graph.nodes[0]!.id, agent);
  assert.equal(graph.nodes[0]!.type, "Agent");
  assert.ok(graph.nodes.every((n) => n.title !== "Private to the other agent"), "another agent's private memory never appears");
  assert.equal(graph.truncated, false);

  // One lineage: the retracted original, the kept prefix and the correction.
  const lineage = graph.nodes.filter((n) => n.lineageId === leeds.logical_id);
  assert.equal(lineage.length, 3);
  const original = byId.get(leeds.id)!;
  const prefix = lineage.find((n) => n.id !== leeds.id && n.id !== york.id)!;
  assert.ok(original.recordedTo, "the original is retracted");
  assert.equal(original.supersededById, york.id);
  assert.equal(prefix.supersededById, york.id, "the kept prefix hands over to the correction");
  assert.equal(prefix.validTo, "2024-01-01T00:00:00.000Z");
  assert.deepEqual(lineage.map((n) => n.version).sort(), [1, 2, 3]);
  assert.equal(byId.get(york.id)!.changeReason, "Moved");

  // Relationships become entities joined through the fact that relates them.
  const subject = byId.get("entity:agent:research-node")!;
  assert.equal(subject.type, "Entity");
  assert.ok(byId.has("entity:agent:city:oslo") && byId.has("entity:agent:city:lima"));
  assert.equal(edge("entity:agent:research-node", hosted.id)?.type, "subject");
  assert.equal(edge(hosted.id, "entity:agent:city:oslo")?.type, "hosted-in");

  // Projects and shared knowledge are hubs the agent can see.
  assert.equal(byId.get("project:avraxe")?.type, "Project");
  assert.ok(edge(deploy.id, "project:avraxe") && edge(agent, "project:avraxe"));
  assert.ok(edge(shared.id, "organization") && edge(agent, "organization"));
  assert.equal(edge(agent, online.id)?.type, "remembers");
  assert.equal(byId.get(online.id)!.memory?.source, "probe");

  assert.equal(edge(online.id, deploy.id)?.type, "supports");
  const contradiction = graph.edges.find((e) => e.type === "contradicts")!;
  assert.deepEqual([contradiction.from, contradiction.to], [a, b]);
  assert.equal(contradiction.validTo, null);
  assert.equal(contradiction.changeReason, "queue · online");

  // The shared Sentinel model reads the response directly.
  const now = Date.parse(graph.to);
  const current = snapshot(graph, now, { axis: "valid", history: false });
  assert.ok(current.state.get(york.id) === "live" && current.state.get(prefix.id) === "past" && current.state.get(leeds.id) === "past");
  assert.ok(current.contradicted.has(online.id) && current.contradicted.has(york.id));
  const lineageStory = (axis: "valid" | "recorded") => changeEvents(graph, axis)
    .filter((e) => e.kind !== "contradiction" && [leeds.id, prefix.id, york.id].includes(e.nodeId));
  const valid = lineageStory("valid");
  assert.deepEqual(valid.map((e) => e.kind).sort(), ["added", "superseded"]);
  const recorded = lineageStory("recorded");
  assert.deepEqual(recorded.map((e) => `${e.kind}:${e.nodeId === york.id ? "york" : e.nodeId === leeds.id ? "leeds" : "prefix"}`).sort(),
    ["added:leeds", "superseded:york"]);
});

test("the timeline graph is scoped like every other memory read", async () => {
  const owner = await tenant(db);
  const outsider = await tenant(db);
  const agent = (await call(owner.token, "POST", "/api/agents", { name: "Scoped", role: "R" })).json.id;
  const sibling = (await call(owner.token, "POST", "/api/agents", { name: "Sibling", role: "R" })).json.id;
  const runtime = (await call(owner.token, "POST", "/api/principals", { name: "Runtime", role: "operator", agentId: sibling })).json.token;
  const viewer = (await call(owner.token, "POST", "/api/principals", { name: "Auditor", role: "viewer" })).json.token;
  assert.equal((await call(outsider.token, "GET", `/api/agents/${agent}/graph/timeline`)).status, 404);
  assert.equal((await call(runtime, "GET", `/api/agents/${agent}/graph/timeline`)).status, 404);
  assert.equal((await call(runtime, "GET", `/api/agents/${sibling}/graph/timeline`)).status, 200);
  const empty = await call(viewer, "GET", `/api/agents/${agent}/graph/timeline`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.nodes.map((n: { type: string }) => n.type), ["Agent"]);
  assert.deepEqual(empty.json.edges, []);
});

test("the console serves only its own files and the type-stripped shared model", async () => {
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);

  const main = await fetch(base + "/js/main.js");
  assert.equal(main.status, 200);
  assert.match(main.headers.get("content-type") ?? "", /text\/javascript/);

  const model = await fetch(base + "/lib/graph/timeline-model.ts");
  assert.equal(model.status, 200);
  assert.match(model.headers.get("content-type") ?? "", /text\/javascript/);
  const source = await model.text();
  assert.match(source, /export function snapshot\(/);
  assert.match(source, /from "\.\/semantics\.ts"/);
  assert.doesNotMatch(source, /\binterface\s+\w+|:\s*TimelineGraph\b/, "types are stripped");
  // Runs as plain JavaScript once its one relative import is satisfied.
  const semantics = await (await fetch(base + "/lib/graph/semantics.ts")).text();
  const semanticsUrl = "data:text/javascript;base64," + Buffer.from(semantics).toString("base64");
  const runnable = source.replace(/from "\.\/semantics\.ts"/, `from "${semanticsUrl}"`);
  const loaded = await import("data:text/javascript;base64," + Buffer.from(runnable).toString("base64"));
  assert.equal(typeof loaded.snapshot, "function");

  for (const path of ["/lib/knowledge/types.ts", "/lib/graph/../../http/app.ts", "/lib/graph/%2e%2e/%2e%2e/http/app.ts",
    "/package.json", "/../package.json", "/.env", "/public/index.html", "/js/../../src/config.ts"]) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
});

test("the latest events start a live cursor that sees exactly what commits next", async () => {
  const { token } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Live", role: "R" })).json.id;
  const facts = [];
  for (const i of [0, 1, 2]) facts.push((await call(token, "POST", `/api/agents/${agent}/memory`, { content: `Fact ${i}`, source: "s" })).json);
  const tail = (await call(token, "GET", "/api/events?latest=2")).json;
  assert.deepEqual(tail.map((e: { aggregate_id: string }) => e.aggregate_id), [facts[1].id, facts[2].id], "newest two, oldest first");
  const next = (await call(token, "POST", `/api/agents/${agent}/memory`, { content: "Fact 3", source: "s" })).json;
  const followed = (await call(token, "GET", "/api/events?after=" + encodeURIComponent(tail.at(-1).cursor))).json;
  assert.deepEqual(followed.map((e: { aggregate_id: string }) => e.aggregate_id), [next.id]);
  assert.equal(followed[0].payload.agentId, agent);
});
