import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { testDatabase, tenant } from "./helpers.ts";
import type { Db } from "../src/db/pool.ts";
import { changeAgentModel, createAgent, getAgent } from "../src/agents/agents.ts";
import { readEvents } from "../src/events/outbox.ts";
import { RuntimeDeclined, RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { clearModelCatalogCache, listProviderModels, parseProviders, providerRuntime, splitModel } from "../src/runtimes/providers.ts";
import { enqueueChat } from "../src/execution/tasks.ts";
import { Worker } from "../src/execution/worker.ts";
import { recoveryMetrics } from "../src/recovery/metrics.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop?.());
beforeEach(() => db.query(`UPDATE tasks SET status = 'cancelled', finished_at = clock_timestamp(), lease_owner = NULL, lease_token = NULL,
  lease_expires_at = NULL WHERE status IN ('queued', 'running')`));

type Seen = { path: string; headers: IncomingMessage["headers"]; body: any };
async function provider(handler: (seen: Seen) => { status?: number; json: unknown }) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const s = { path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null };
      seen.push(s);
      const { status = 200, json } = handler(s);
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(json));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("providers file: keys only from files or env, https or local endpoints, owner prices", () => {
  const env = { DEEPSEEK_KEY: "sk-test" };
  const [p] = parseProviders({ providers: [{ id: "deepseek", baseUrl: "https://api.deepseek.example/v1/", keyEnv: "DEEPSEEK_KEY",
    pricing: { "deepseek-chat": { inputPerMTok: 0.5, outputPerMTok: 2 } } }] }, env);
  assert.deepEqual([p!.id, p!.kind, p!.baseUrl, p!.apiKey], ["deepseek", "openai", "https://api.deepseek.example/v1", "sk-test"]);
  assert.throws(() => parseProviders({ providers: [{ id: "x", baseUrl: "https://a", apiKey: "inline" }] }), /keyFile or keyEnv/);
  assert.throws(() => parseProviders({ providers: [{ id: "x", baseUrl: "http://203.0.113.9/v1" }] }), /https/);
  assert.throws(() => parseProviders({ providers: [{ id: "x", baseUrl: "https://a", keyEnv: "MISSING" }] }, {}), /empty/);
  assert.throws(() => parseProviders({ providers: [{ id: "a", baseUrl: "https://a" }, { id: "a", baseUrl: "https://b" }] }), /unique/);
  // Local inference servers: loopback or a Compose service name over plain HTTP, no key needed.
  assert.equal(parseProviders({ providers: [{ id: "local", baseUrl: "http://vllm:8000/v1" }] })[0]!.apiKey, null);
  const byId = new Map([["qwen", p!], ["deepseek", p!]]);
  assert.deepEqual(splitModel("deepseek/org/model-7b", byId)?.model, "org/model-7b", "model ids may contain slashes");
  assert.equal(splitModel("unknown/model", byId), null);
});

test("routing, discovery, usage cost and refusals across OpenAI-compatible and Anthropic providers", async () => {
  const openai = await provider(({ path, body }) => path === "/v1/models"
    ? { json: { data: [{ id: "glm-test" }, { id: "glm-air" }] } }
    : { json: { model: body.model, choices: [{ finish_reason: "stop", message: { content: `openai:${body.model}` } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } } });
  const anthropic = await provider(({ path, body }) => path.startsWith("/v1/models")
    ? { json: { data: [{ id: "claude-test-1" }], has_more: false } }
    : body.messages.at(-1).content === "refuse"
      ? { json: { model: body.model, content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: null }, usage: { input_tokens: 9, output_tokens: 0 } } }
      : { json: { model: body.model, content: [{ type: "text", text: `anthropic:${body.system}` }], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 4 } } });
  try {
    clearModelCatalogCache();
    const providers = parseProviders({ providers: [
      { id: "glm", baseUrl: `${openai.url}/v1`, keyEnv: "GLM_KEY", pricing: { "glm-test": { inputPerMTok: 1, outputPerMTok: 4 } } },
      { id: "claude", kind: "anthropic", baseUrl: anthropic.url, keyEnv: "ANTHROPIC_KEY" },
    ] }, { GLM_KEY: "glm-secret", ANTHROPIC_KEY: "ant-secret" });
    const runtime = providerRuntime(providers, null, null);
    const signal = new AbortController().signal;

    const viaGlm = await runtime.execute({ model: "glm/glm-test", messages: [{ role: "user", content: "hi" }] }, signal);
    assert.equal(viaGlm.text, "openai:glm-test");
    assert.equal(viaGlm.actualModel, "glm/glm-test");
    assert.deepEqual(viaGlm.usage, { inputTokens: 1000, outputTokens: 500, estimatedCostUsd: 0.003, actualCostUsd: null }, "priced from owner configuration");
    assert.equal(openai.seen.at(-1)!.headers.authorization, "Bearer glm-secret");

    const viaClaude = await runtime.execute({ model: "claude/claude-test-1",
      messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }] }, signal);
    assert.equal(viaClaude.text, "anthropic:be brief");
    assert.equal(viaClaude.usage?.estimatedCostUsd, null, "no price configured: cost unknown, not guessed");
    const sent = anthropic.seen.at(-1)!;
    assert.deepEqual([sent.path, sent.headers["x-api-key"], typeof sent.headers["anthropic-version"]], ["/v1/messages", "ant-secret", "string"]);
    assert.deepEqual(sent.body.messages, [{ role: "user", content: "hi" }], "system prompt goes in the system field");
    await assert.rejects(runtime.execute({ model: "claude/claude-test-1", messages: [{ role: "user", content: "refuse" }] }, signal),
      (e: unknown) => e instanceof RuntimeDeclined);
    await assert.rejects(runtime.execute({ model: "nowhere/model", messages: [{ role: "user", content: "x" }] }, signal), /No configured provider/);

    const catalog = await Promise.all(providers.map((p) => listProviderModels(p)));
    assert.deepEqual(catalog.map((c) => [c.provider, c.models, c.priced]),
      [["glm", ["glm-air", "glm-test"], ["glm-test"]], ["claude", ["claude-test-1"], []]]);
  } finally {
    await openai.close();
    await anthropic.close();
  }
});

test("owner fallback models serve a task after a technical failure, never after a refusal", async () => {
  const flaky = await provider(({ body }) => {
    if (body.model.startsWith("down")) return { status: 503, json: { error: { message: "overloaded" } } };
    if (body.model === "refuser") return { json: { choices: [{ finish_reason: "content_filter", message: { content: "" } }] } };
    return { json: { model: body.model, choices: [{ finish_reason: "stop", message: { content: `served by ${body.model}` } }], usage: { prompt_tokens: 10, completion_tokens: 2 } } };
  });
  try {
    const providers = parseProviders({ providers: [{ id: "p", baseUrl: `${flaky.url}/v1`,
      pricing: { backup: { inputPerMTok: 100, outputPerMTok: 1000 } } }] });
    const registry = new RuntimeRegistry().register(providerRuntime(providers, null, null));
    const { principal } = await tenant(db);
    const agent = await createAgent(db, principal, { name: "Router", role: "R", model: "p/down-1" });
    await assert.rejects(changeAgentModel(db, principal, agent.id, { fallbacks: ["p/down-1"] }), /differ from the primary/);
    await assert.rejects(changeAgentModel(db, principal, agent.id, { fallbacks: ["a", "b", "c", "d"] }), /at most 3/);
    const configured = await changeAgentModel(db, principal, agent.id, { fallbacks: ["p/down-2", "p/backup"] });
    assert.deepEqual(configured.model_fallbacks, ["p/down-2", "p/backup"]);
    assert.equal(configured.model, "p/down-1", "changing fallbacks keeps the primary");

    const worker = new Worker({ db, registry, workerId: "router", log: () => undefined, leaseMs: 30_000 });
    const run = async () => { while (await worker.tick()) await worker.drain(); await worker.drain(); };
    const { task } = await enqueueChat(db, registry, principal, agent.id, { message: "do the work" });
    await run();
    const done = (await db.query("SELECT status, output, actual_model, cost_usd FROM tasks WHERE id = $1", [task.id])).rows[0];
    assert.equal(done.status, "succeeded");
    assert.equal(done.output.answer, "served by backup");
    assert.equal(done.actual_model, "p/backup");
    assert.equal(Number(done.cost_usd), 0.003, "cost of the model that served, at the owner's price");
    assert.deepEqual(done.output.modelFallback.attempts.map((a: { model: string }) => a.model), ["p/down-1", "p/down-2"]);
    assert.match(done.output.modelFallback.attempts[0].error, /HTTP 503/);
    assert.ok((await readEvents(db, principal.tenantId, "0:0", 500)).some((e) => e.topic === "task.model_fallback"));
    assert.equal((await recoveryMetrics(db, principal, agent.id)).tasksServedByFallbackModel, 1);

    // A refusal is binding: the fallback chain is not consulted and the task is not retried.
    await changeAgentModel(db, principal, agent.id, { model: "p/refuser", fallbacks: ["p/backup"] });
    const refused = (await enqueueChat(db, registry, principal, agent.id, { message: "declined" })).task;
    flaky.seen.length = 0;
    await run();
    const r = (await db.query("SELECT status, error FROM tasks WHERE id = $1", [refused.id])).rows[0];
    assert.equal(r.status, "failed");
    assert.match(r.error, /declined/);
    assert.deepEqual(flaky.seen.map((s) => s.body.model), ["refuser"]);
  } finally {
    await flaky.close();
  }
});
