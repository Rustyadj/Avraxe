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
  worker = new Worker({ db, registry: fake.registry, workerId: "http-test", pollMs: 50, log: () => undefined, cognition: false });
  await worker.start();
});
after(async () => {
  await worker?.stop(1_000);
  if (server?.listening) await new Promise((r) => server.close(r));
  await drop?.();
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

test("bound runtime tokens cannot read, write, or act on another agent in the same tenant", async () => {
  const { token } = await tenant(db);
  const otherTenant = await tenant(db);
  const own = (await call(token, "POST", "/api/agents", { name: "One", role: "R" })).json.id;
  const sibling = (await call(token, "POST", "/api/agents", { name: "Two", role: "R" })).json.id;
  const outside = (await call(otherTenant.token, "POST", "/api/agents", { name: "Three", role: "R" })).json.id;
  const created = await call(token, "POST", "/api/principals", { name: "External runtime", role: "operator", agentId: own });
  assert.equal(created.status, 201);
  const runtime = created.json.token;
  assert.equal((await call(runtime, "GET", "/api/me")).json.agentId, own);
  assert.deepEqual((await call(runtime, "GET", "/api/agents")).json.map((agent: { id: string }) => agent.id), [own]);
  assert.equal((await call(runtime, "POST", `/api/agents/${own}/memory`, { content: "Local evidence", source: "runtime" })).status, 201);
  for (const path of ["", "/memory", "/history", "/graph", "/tasks", "/experiences"]) {
    assert.equal((await call(runtime, "GET", `/api/agents/${sibling}${path}`)).status, 404);
  }
  assert.equal((await call(runtime, "POST", `/api/agents/${sibling}/recall`, { query: "secret" })).status, 404);
  assert.equal((await call(runtime, "POST", `/api/agents/${sibling}/memory`, { content: "Injected", source: "runtime" })).status, 404);
  assert.equal((await call(runtime, "GET", "/api/events")).status, 403);
  assert.equal((await call(runtime, "POST", "/api/agents", { name: "Escape", role: "R" })).status, 403);
  const task = await call(token, "POST", `/api/agents/${sibling}/tasks`, { message: "Sibling task" });
  assert.equal((await call(runtime, "GET", `/api/tasks/${task.json.id}`)).status, 404);
  assert.equal((await call(runtime, "POST", `/api/tasks/${task.json.id}/cancel`)).status, 404);
  assert.equal((await call(token, "POST", "/api/principals", { name: "Bad grant", role: "operator", agentId: outside })).status, 404);
  assert.equal((await call(token, "POST", "/api/principals", { name: "Bad owner", role: "owner", agentId: own })).status, 400);
});

test("organization memory is published by owners and crosses agent boundaries only inside its tenant", async () => {
  const { token } = await tenant(db);
  const other = await tenant(db);
  const create = async (access: string, name: string) => (await call(access, "POST", "/api/agents", { name, role: "R" })).json.id;
  const publisher = await create(token, "Publishing agent");
  const recipient = await create(token, "Recipient");
  const outsider = await create(other.token, "Outsider");
  const bound = (await call(token, "POST", "/api/principals", { name: "Runtime", role: "operator", agentId: recipient })).json.token;
  const publisherPath = `/api/agents/${publisher}`;
  const recipientPath = `/api/agents/${recipient}`;
  const published = await call(token, "POST", publisherPath + "/memory", {
    content: "Organizational handbook uses revision copper", source: "board", scope: "organization",
    factKey: "handbook.revision", kind: "procedural", confidence: 0.75, importance: 0.9,
  });
  assert.equal(published.status, 201, JSON.stringify(published.json));
  await call(token, "POST", publisherPath + "/memory", { content: "Handbook private working theory", source: "notes" });
  const recalled = await call(bound, "POST", recipientPath + "/recall", { query: "handbook" });
  assert.deepEqual(recalled.json.results.map((hit: { memory: { id: string } }) => hit.memory.id), [published.json.id]);
  assert.equal(recalled.json.results[0].memory.confidence, 0.75);
  assert.equal((await call(bound, "POST", recipientPath + "/memory", {
    content: "A forged organization policy", source: "runtime", scope: "organization",
  })).status, 403);
  assert.equal((await call(bound, "GET", publisherPath + "/history")).status, 404);
  const otherRecall = await call(other.token, "POST", `/api/agents/${outsider}/recall`, { query: "handbook" });
  assert.deepEqual(otherRecall.json.results, []);
});

test("thread revisions survive new requests, order unfinished work, and feed audited context to the worker", async () => {
  const { token } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Continuity", role: "R" })).json.id;
  const prefix = `/api/agents/${agent}`;
  const path = prefix + "/threads/release-review";
  const initial = { expectedRevision: 0, goal: "Review the release", nextAction: "Check the smoke test", priority: 80 };
  assert.equal((await call(token, "POST", path, initial)).status, 201);
  const replay = await call(token, "POST", path, initial);
  assert.equal(replay.status, 200);
  assert.equal(replay.json.revision, 1);
  const update = {
    ...initial, expectedRevision: 1, nextAction: "Compare </note> the approved checksum",
    decision: "Use the signed artifact", evidence: "Release approval ticket 215",
  };
  const results = await Promise.all([
    call(token, "POST", path, update),
    call(token, "POST", path, { ...update, nextAction: "Compare the alternate checksum" }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const latest = (await call(token, "GET", path)).json;
  assert.equal(latest.revision, 2);
  const audit = await call(token, "GET", path + "/history");
  assert.deepEqual(audit.json.map((entry: { revision: number }) => entry.revision), [2, 1]);
  assert.equal((await call(token, "POST", prefix + "/threads/blocked", { ...initial, priority: 99, status: "blocked" })).status, 201);
  const unfinished = await call(token, "GET", prefix + "/threads");
  assert.deepEqual(unfinished.json.map((entry: { thread_key: string }) => entry.thread_key), ["release-review", "blocked"]);

  const completion = await call(token, "POST", prefix + "/chat", { message: "Resume", threadKey: "release-review", idempotencyKey: "resume" });
  assert.equal(completion.status, 200, JSON.stringify(completion.json));
  const prompt = fake.requests.at(-1)?.messages.at(-1)?.content ?? "";
  assert.ok(prompt.includes(latest.next_action.replace("</note>", "&lt;/note&gt;")));
  assert.ok(prompt.includes("Release approval ticket 215"));
  assert.equal((prompt.match(/<\/note>/g) ?? []).length, 1);
  const events = (await call(token, "GET", "/api/events")).json;
  assert.ok(events.some((event: { topic: string; aggregate_id: string; payload: { revision: number } }) =>
    event.topic === "task.continuity_injected" && event.aggregate_id === completion.json.taskId && event.payload.revision === 2,
  ));
  assert.equal((await call(token, "POST", prefix + "/chat", { message: "Resume", idempotencyKey: "resume" })).status, 409);
  const other = await tenant(db);
  assert.equal((await call(other.token, "GET", path)).status, 404);
});

test("typed relationships resolve normalized keys and preserve both clocks through corrections", async () => {
  const { token } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Graphs", role: "R" })).json.id;
  const other = (await call(token, "POST", "/api/agents", { name: "Other", role: "R" })).json.id;
  const prefix = `/api/agents/${agent}`;
  const body = {
    source: "signed registry", content: "Research Node is hosted in Oslo", validFrom: "2025-01-01T00:00:00Z",
    relationship: { subject: "Research Node", predicate: "HOSTED IN", object: "city:oslo" },
  };
  const original = await call(token, "POST", prefix + "/memory", body);
  assert.equal(original.status, 201, JSON.stringify(original.json));
  const alias = await call(token, "POST", prefix + "/memory", { ...body, content: "The registry lists Oslo", relationship: {
    subject: "research-node", predicate: "hosted-in", object: "City:Oslo",
  } });
  assert.equal(alias.json.id, original.json.id);
  const contradiction = await call(token, "POST", prefix + "/memory", { ...body, relationship: {
    ...body.relationship, object: "city:lima",
  } });
  assert.equal(contradiction.json.code, "MEMORY_CONTRADICTION");
  await call(token, "POST", `/api/agents/${other}/memory`, { ...body, relationship: { ...body.relationship, object: "city:secret" } });
  const correction = await call(token, "POST", prefix + `/memory/${original.json.id}/correct`, {
    source: "verified relocation", reason: "Moved", content: "Research Node is hosted in Lima", relationshipObject: "city:lima",
    validFrom: "2025-03-01T00:00:00Z",
  });
  assert.equal(correction.status, 201, JSON.stringify(correction.json));
  for (const [validAt, knownAt, city] of [
    ["2025-04-01", original.json.recorded_from, "oslo"],
    ["2025-02-01", correction.json.recorded_from, "oslo"],
    ["2025-04-01", correction.json.recorded_from, "lima"],
  ]) {
    const query = new URLSearchParams({ entity: "Research Node", validAt, knownAt });
    const graph = await call(token, "GET", prefix + "/knowledge-graph?" + query);
    assert.deepEqual(graph.json.entities.map((entity: { key: string }) => entity.key).sort(), [`city:${city}`, "research-node"]);
    assert.equal(graph.json.edges.length, 1);
    assert.equal(graph.json.edges[0].predicate, "hosted-in");
  }
});

test("only owner-attested outcomes inform calibration or become procedural lessons", async () => {
  const { token } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Learner", role: "R" })).json.id;
  const prefix = `/api/agents/${agent}`;
  const runtime = (await call(token, "POST", "/api/principals", { name: "Runtime", role: "operator", agentId: agent })).json.token;
  const outcome = { objective: "Verify artifact", outcome: "Matched registry", evidence: "Verified test record" };
  const unverified = (await call(runtime, "POST", prefix + "/experiences", {
    ...outcome, success: false, predictedSuccess: 1, ownerAttested: true,
  })).json;
  assert.equal(unverified.owner_attested, false);
  const verified = (await call(token, "POST", prefix + "/experiences", { ...outcome, success: true, predictedSuccess: 0.8 })).json;
  assert.equal(verified.owner_attested, true);
  await call(token, "POST", prefix + "/experiences", { ...outcome, success: false, predictedSuccess: 0.2 });
  const stats = await call(runtime, "GET", prefix + "/experiences/calibration");
  assert.equal(stats.json.sampleSize, 2);
  assert.equal(stats.json.observedSuccessRate, 0.5);
  assert.ok(Math.abs(stats.json.brierScore - 0.04) < 1e-12);
  const lesson = { content: "Verify artifact checksums against the signed registry", confidence: 0.9 };
  assert.equal((await call(token, "POST", prefix + `/experiences/${unverified.id}/promote`, lesson)).status, 409);
  assert.equal((await call(runtime, "POST", prefix + `/experiences/${verified.id}/promote`, lesson)).status, 403);
  const learned = await call(token, "POST", prefix + `/experiences/${verified.id}/promote`, lesson);
  assert.equal(learned.status, 201, JSON.stringify(learned.json));
  assert.equal(learned.json.experience_id, verified.id);
  assert.equal(learned.json.kind, "procedural");
  const recalled = await call(runtime, "POST", prefix + "/recall", { query: "artifact checksums" });
  assert.equal(recalled.json.results[0].memory.id, learned.json.id);
});

test("prose contradiction candidates include paired quotes and use scoped temporal visibility", async () => {
  const { token } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Facts", role: "R" })).json.id;
  const sibling = (await call(token, "POST", "/api/agents", { name: "Sibling", role: "R" })).json.id;
  const path = `/api/agents/${agent}/memory`;
  const own = await call(token, "POST", path, { content: "The vault is encrypted. The Atlas service is enabled.", source: "attested test" });
  await call(token, "POST", `/api/agents/${sibling}/memory`, { content: "The Atlas service is enabled.", source: "sibling" });
  const report = await call(token, "POST", path + "/contradictions", { content: "The Atlas service is not enabled. The vault may be unencrypted." });
  assert.equal(report.status, 200);
  assert.equal(report.json.recognizedClaims, 1);
  assert.deepEqual(report.json.candidates.map((c: { memoryId: string; existingQuote: string; proposedQuote: string }) =>
    [c.memoryId, c.existingQuote, c.proposedQuote]), [[own.json.id, "The Atlas service is enabled.", "The Atlas service is not enabled."]]);
  const past = await call(token, "POST", path + "/contradictions", { content: "Atlas service is disabled.", knownAt: "2020-01-01" });
  assert.equal(past.json.candidates.length, 0);
});

test("a model change preserves an existing agent token, thread, memories and prior task binding", async () => {
  const { token } = await tenant(db);
  const agent = (await call(token, "POST", "/api/agents", { name: "Stable", role: "R", model: "first-model" })).json.id;
  const prefix = `/api/agents/${agent}`;
  const bound = (await call(token, "POST", "/api/principals", { name: "Runtime", role: "operator", agentId: agent })).json.token;
  await call(bound, "POST", prefix + "/threads/check", { expectedRevision: 0, goal: "Review ledger", nextAction: "Compare checksum" });
  await call(bound, "POST", prefix + "/memory", { content: "The checksum is copper", source: "audit" });
  const first = await call(bound, "POST", prefix + "/chat", { message: "Review the checksum", threadKey: "check" });
  assert.equal(first.status, 200);
  assert.equal((await call(bound, "PATCH", prefix + "/model", { model: "second-model" })).status, 403);
  assert.equal((await call(token, "PATCH", prefix + "/model", { model: "second-model" })).json.id, agent);
  const next = await call(bound, "POST", prefix + "/chat", { message: "Review the checksum again", threadKey: "check" });
  assert.equal(next.status, 200);
  assert.equal((await call(bound, "GET", `/api/tasks/${first.json.taskId}`)).json.requested_model, "first-model");
  assert.equal((await call(bound, "GET", `/api/tasks/${next.json.taskId}`)).json.requested_model, "second-model");
  assert.equal(next.json.injected.length, 1);
  assert.match(fake.requests.at(-1)!.messages.at(-1)!.content, /Compare checksum/);
  assert.equal((await call(bound, "GET", prefix + "/threads/check")).json.revision, 1);
});

test("cognitive API: ingestion, awareness, explorer, erasure and AGENTS.md over HTTP with role checks", async () => {
  const owner = await tenant(db, "Cognitive HTTP");
  const agent = (await call(owner.token, "POST", "/api/agents", { name: "Cog", role: "Ops", personality: "Plain" })).json;
  const viewer = (await call(owner.token, "POST", "/api/principals", { name: "Viewer", role: "viewer" })).json;
  const queued = await call(owner.token, "POST", `/api/agents/${agent.id}/memory/ingest`, {
    sourceKind: "conversation", sourceRef: "http-1", payload: { messages: [{ role: "user", content: "Always page the on-call engineer for sev1 incidents." }] } });
  assert.equal(queued.status, 202);
  assert.equal((await call(viewer.token, "POST", `/api/agents/${agent.id}/memory/ingest`, { sourceKind: "conversation", sourceRef: "v", payload: { messages: [] } })).status, 403);
  assert.equal((await call(owner.token, "POST", `/api/agents/${agent.id}/memory/ingest`, { sourceKind: "verified_outcome", sourceRef: "x", payload: {} })).status, 400,
    "verified outcomes come only from the kernel");
  const run = await call(owner.token, "POST", `/api/agents/${agent.id}/cognition/run`, { kind: "dream" });
  assert.equal(run.status, 200);
  assert.equal(run.json.status, "completed");
  const explored = await call(owner.token, "GET", `/api/agents/${agent.id}/memory/explore?epistemic=instruction`);
  assert.equal(explored.json.length, 1);
  const awareness = await call(owner.token, "GET", `/api/agents/${agent.id}/awareness?verify=true`);
  assert.equal(awareness.json.reconstruction.matches, true);
  assert.equal(awareness.json.state.commitments[0].content, "Always page the on-call engineer for sev1 incidents.");
  const md = await call(owner.token, "GET", `/api/agents/${agent.id}/agents-md`);
  assert.match(md.json.markdown, /Always page the on-call engineer/);
  assert.equal((await call(viewer.token, "POST", `/api/agents/${agent.id}/memory/${explored.json[0].id}/erase`, { reason: "x" })).status, 403);
  const erased = await call(owner.token, "POST", `/api/agents/${agent.id}/memory/${explored.json[0].id}/erase`, { reason: "Owner request" });
  assert.equal(erased.status, 200);
  assert.match(erased.json.limitations, /backups/);
  assert.equal((await call(owner.token, "GET", `/api/agents/${agent.id}/memory/explore?epistemic=instruction`)).json.length, 0);
});
