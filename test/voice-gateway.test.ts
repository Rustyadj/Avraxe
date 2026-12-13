import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { configureAgent, createAgent } from "../src/agents/agents.ts";
import { Worker } from "../src/execution/worker.ts";
import { createApp } from "../src/http/app.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { GATEWAY_TOOL_NAMES, normalizeName, rankAgents, redact, validateArgs } from "../src/integrations/voice-gateway.ts";
import { createNativeBridge, flatten, nativeBridgeRuntimes } from "../src/runtimes/native-bridge.ts";
import { RuntimeRegistry, type Runtime, type RuntimeRequest } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "./helpers.ts";

type Json = Record<string, any>;

/** Runtime double for the "claude" and "codex" runtime ids: answers as the named agent, never touches a network. */
function agentRuntime(id: string, requests: RuntimeRequest[], answer?: (r: RuntimeRequest) => string): Runtime {
  return {
    id, atMostOnce: false, defaultModel: "test-model",
    async execute(request) {
      requests.push(request);
      const system = request.messages.find((m) => m.role === "system")?.content ?? "";
      const user = request.messages.at(-1)!.content;
      return { text: answer ? answer(request) : `[${id}] reply to: ${user.replace(/\s+/g, " ").slice(-160)} | knows: ${/Ocean blue/.test(system + user) ? "ocean" : "-"}`,
        actualModel: "test-model" };
    },
  };
}

async function stack(options: { limits?: { perMinute: number; writesPerMinute: number } } = {}) {
  const { db, drop } = await testDatabase();
  const requests: RuntimeRequest[] = [];
  const registry = new RuntimeRegistry().register(agentRuntime("claude", requests)).register(agentRuntime("codex", requests));
  const app = createApp({ db, registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 0, log: () => {} });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const worker = new Worker({ db, registry, workerId: "voice-test", log: () => {}, cognition: false, pollMs: 100 });
  const owner = await tenant(db, "Voice");
  const gateway = await createPrincipal(db, owner.principal, { name: "ChatGPT voice gateway", role: "owner" });
  const clients: Client[] = [];
  const connect = async (token = gateway.token) => {
    const client = new Client({ name: "chatgpt-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(client);
    return client;
  };
  const call = async (client: Client, name: string, args: Json = {}) => {
    const result = await client.callTool({ name, arguments: args }) as Json;
    const body = JSON.parse(result.content[0].text);
    return result.isError ? { error: body } : body;
  };
  return { db, app, origin, worker, owner, gateway, requests, connect, call, registry,
    async close() {
      for (const c of clients) await c.close().catch(() => {});
      await worker.stop(5_000);
      app.close();
      await drop();
    } };
}

test("unit: agent resolution, validation, redaction", () => {
  const agents = [
    { id: "a", name: "Claude Code", runtime: "claude", role: "Engineer" },
    { id: "b", name: "Codex", runtime: "codex", role: "Engineer" },
    { id: "c", name: "Research Lisa", runtime: "hermes", role: "Researcher" },
    { id: "d", name: "Lisa", runtime: "hermes", role: "Assistant" },
  ] as any[];
  assert.equal(rankAgents(agents, new Map(), "claude code")[0]!.agent.id, "a");
  assert.equal(rankAgents(agents, new Map(), "Claude")[0]!.agent.id, "a");
  assert.equal(rankAgents(agents, new Map([["b", ["the coder"]]]), "the coder")[0]!.agent.id, "b");
  const lisa = rankAgents(agents, new Map(), "Lisa");
  assert.equal(lisa[0]!.agent.id, "d", "exact name outranks a partial match");
  const hermes = rankAgents(agents, new Map(), "hermes");
  assert.equal(hermes[0]!.score, hermes[1]!.score, "two Hermes agents tie, so the gateway must refuse to guess");
  assert.equal(normalizeName("  Claude-Code! "), "claude code");
  const schema = { type: "object" as const, properties: { a: { type: "string", minLength: 1, maxLength: 3 } }, required: ["a"], additionalProperties: false as const };
  assert.throws(() => validateArgs(schema, { a: "toolong" }));
  assert.throws(() => validateArgs(schema, { a: "ok", extra: 1 }));
  assert.throws(() => validateArgs(schema, {}));
  assert.deepEqual(validateArgs(schema, { a: "ok" }), { a: "ok" });
  const token = "avx_" + "A".repeat(43);
  assert.equal(redact(`key ${token} and sk-${"x".repeat(24)} Bearer ${"y".repeat(30)}`), "key [redacted] and [redacted] Bearer [redacted]");
});

test("gateway rejects unauthenticated, viewer and agent-bound callers; operators lose admin tools", async () => {
  const s = await stack();
  try {
    const none = await fetch(s.origin + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(none.status, 401);
    assert.match(none.headers.get("www-authenticate") ?? "", /Bearer/);
    const agent = await createAgent(s.db, s.owner.principal, { name: "Bound", role: "x", runtime: "claude", model: "m" });
    const viewer = await createPrincipal(s.db, s.owner.principal, { name: "Viewer", role: "viewer" });
    const bound = await createPrincipal(s.db, s.owner.principal, { name: "Bound", role: "operator", agentId: agent.id });
    await assert.rejects(s.connect(viewer.token));
    await assert.rejects(s.connect(bound.token));
    await assert.rejects(s.connect("avx_" + "Z".repeat(43)));
    assert.equal((await fetch(s.origin + "/mcp")).status, 405);
    const owner = await s.connect();
    assert.deepEqual((await owner.listTools()).tools.map((t) => t.name).sort(), [...GATEWAY_TOOL_NAMES].sort());
    const operator = await createPrincipal(s.db, s.owner.principal, { name: "Operator", role: "operator" });
    const names = (await (await s.connect(operator.token)).listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes("avraxe_configure_agent") && !names.includes("avraxe_reauthorize_operation") && names.includes("avraxe_chat_with_agent"));
    const tools = (await owner.listTools()).tools;
    assert.equal(tools.find((t) => t.name === "avraxe_cancel_task")!.annotations!.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "avraxe_list_agents")!.annotations!.readOnlyHint, true);
    const audited = await s.db.query("SELECT count(*)::int AS n FROM voice_audit");
    assert.equal(audited.rows[0].n, 0, "listing tools is not a tool call");
  } finally {
    await s.close();
  }
});

test("discover, chat with attribution, switch agents, refuse ambiguity, never answer for an unavailable agent", async () => {
  const s = await stack();
  try {
    const claude = await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Software engineer", runtime: "claude", model: "opus" });
    const codex = await createAgent(s.db, s.owner.principal, { name: "Codex", role: "Software engineer", runtime: "codex", model: "gpt" });
    const hermes = await createAgent(s.db, s.owner.principal, { name: "Hermes", role: "Researcher", runtime: "hermes", model: "nathan2" });
    await s.worker.start();
    const c = await s.connect();
    const listed = await s.call(c, "avraxe_list_agents");
    assert.equal(listed.agents.length, 3);
    assert.equal(listed.agents.find((a: Json) => a.id === hermes.id).available, false, "hermes runtime not configured here");

    const reply = await s.call(c, "avraxe_chat_with_agent", { agent: "claude", message: "What is two plus two?", requestId: "r1" });
    assert.equal(reply.status, "completed");
    assert.equal(reply.agent.id, claude.id);
    assert.match(reply.result, /^\[claude\] reply to:.*What is two plus two/);
    assert.equal(reply.resultIsAgentContent, true);
    assert.match(reply.speech, /^Claude Code says:/);
    assert.equal(s.requests.at(-1)!.model, "opus");

    const again = await s.call(c, "avraxe_chat_with_agent", { agent: "claude", message: "What is two plus two?", requestId: "r1-retry" });
    assert.equal(again.taskId, reply.taskId, "an identical request within the window is not run twice");
    assert.equal(again.duplicate, true);
    const tasks = await s.db.query("SELECT count(*)::int AS n FROM tasks WHERE agent_id = $1", [claude.id]);
    assert.equal(tasks.rows[0].n, 1);

    const none = await s.call(c, "avraxe_chat_with_agent", { message: "hello" });
    assert.equal(none.error.code, "AGENT_NOT_SELECTED");
    await s.call(c, "avraxe_switch_agent", { agent: "Codex" });
    const codexReply = await s.call(c, "avraxe_chat_with_agent", { message: "Status report please" });
    assert.equal(codexReply.agent.id, codex.id);
    assert.match(codexReply.result, /^\[codex\]/);
    await s.call(c, "avraxe_switch_agent", { agent: "Claude Code" });
    assert.equal((await s.call(c, "avraxe_chat_with_agent", { message: "And you?" })).agent.id, claude.id);

    const ambiguous = await s.call(c, "avraxe_chat_with_agent", { agent: "software engineer", message: "hi" });
    assert.equal(ambiguous.error.code, "AGENT_NOT_FOUND", "roles are not names; delegate_task routes by role");
    const tie = await s.call(c, "avraxe_delegate_task", { instruction: "Refactor the parser", skill: "software engineer" });
    assert.equal(tie.error.code, "AGENT_AMBIGUOUS");
    assert.equal(tie.error.candidates.length, 2);

    const before = (await s.db.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n;
    const down = await s.call(c, "avraxe_chat_with_agent", { agent: "Hermes", message: "research this" });
    assert.equal(down.error.code, "AGENT_UNAVAILABLE");
    assert.equal((await s.db.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n, before, "nothing was queued and nothing was invented");

    const audit = await s.db.query("SELECT tool, outcome, code FROM voice_audit ORDER BY id");
    assert.ok(audit.rows.some((r: Json) => r.tool === "avraxe_chat_with_agent" && r.outcome === "error" && r.code === "AGENT_UNAVAILABLE"));
    assert.ok(audit.rows.every((r: Json) => !JSON.stringify(r).includes("research this")), "arguments are digested, not stored");
  } finally {
    await s.close();
  }
});

test("memory: persists across sessions, corrections replace stale facts in current recall, history keeps both", async () => {
  const s = await stack();
  try {
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "opus" });
    await s.worker.start();
    const first = await s.connect();
    const stored = await s.call(first, "avraxe_remember", { agent: "Claude Code", content: "The owner's favourite colour is Ocean blue", factKey: "owner.colour" });
    await first.close();
    const second = await s.connect();
    const recalled = await s.call(second, "avraxe_memory_recall", { agent: "Claude Code", query: "favourite colour" });
    assert.match(recalled.memories[0].content, /Ocean blue/);
    const chat = await s.call(second, "avraxe_chat_with_agent", { agent: "Claude Code", message: "What is my favourite colour?" });
    assert.match(chat.result, /knows: ocean/, "the kernel injected the remembered fact into the agent's context");
    const fixed = await s.call(second, "avraxe_memory_correct", { agent: "Claude Code", memoryId: stored.memoryId,
      content: "The owner's favourite colour is Forest green", reason: "Owner corrected it" });
    assert.equal(fixed.supersedes, stored.memoryId);
    const now = await s.call(second, "avraxe_memory_recall", { agent: "Claude Code", query: "favourite colour" });
    assert.ok(now.memories.some((m: Json) => /Forest green/.test(m.content)));
    assert.ok(!now.memories.some((m: Json) => /Ocean blue/.test(m.content)), "superseded fact excluded from current recall");
    const hist = await s.call(second, "avraxe_memory_history", { agent: "Claude Code", about: "colour owner favourite" });
    assert.ok(hist.versions.some((v: Json) => /Ocean blue/.test(v.content) && !v.current));
    assert.ok(hist.versions.some((v: Json) => /Forest green/.test(v.content) && v.current && v.reason === "Owner corrected it"));
    const ingested = await s.db.query("SELECT count(*)::int AS n FROM memory_ingestion WHERE source_ref LIKE 'chatgpt-voice:task:%'");
    assert.equal(ingested.rows[0].n, 1, "the finished exchange went through governed ingestion");
  } finally {
    await s.close();
  }
});

test("tasks survive a dropped voice session and an API/worker restart; blocked, resume and cancel", async () => {
  const s = await stack();
  try {
    const claude = await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "opus" });
    const c = await s.connect();
    const assigned = await s.call(c, "avraxe_assign_task", { agent: "Claude Code", instruction: "Audit the Avraxe README for broken links", requestId: "t1" });
    assert.equal(assigned.status, "queued");
    const replay = await s.call(c, "avraxe_assign_task", { agent: "Claude Code", instruction: "Audit the Avraxe README for broken links", requestId: "t1" });
    assert.equal(replay.taskId, assigned.taskId);
    await c.close(); // the voice call ends before any worker runs

    // Restart: a new API process and a new worker over the same database.
    s.app.close();
    const app2 = createApp({ db: s.db, registry: s.registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 0, log: () => {} });
    app2.listen(0, "127.0.0.1");
    await once(app2, "listening");
    const origin2 = `http://127.0.0.1:${(app2.address() as AddressInfo).port}`;
    await s.worker.start();
    const client = new Client({ name: "reconnect", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin2), { requestInit: { headers: { authorization: `Bearer ${s.gateway.token}` } } }));
    let status: Json = {};
    for (let i = 0; i < 50 && status.status !== "completed"; i++) {
      status = await s.call(client, "avraxe_get_task_status", { taskId: assigned.taskId });
      if (status.status !== "completed") await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status.status, "completed");
    assert.match(status.result, /Audit the Avraxe README/);
    assert.match(status.statusMeaning, /not independently verified/);
    const thread = await s.db.query("SELECT status FROM thread_checkpoints WHERE agent_id = $1 AND thread_key = $2 ORDER BY revision DESC LIMIT 1",
      [claude.id, assigned.threadKey]);
    assert.equal(thread.rows[0].status, "completed");

    // A task that fails is listed as blocked work and can be resumed.
    await s.db.query("UPDATE tasks SET status = 'failed', error = 'Model request failed: HTTP 503' WHERE id = $1", [assigned.taskId]);
    const blocked = await s.call(client, "avraxe_list_blocked_tasks");
    assert.ok(blocked.tasks.some((t: Json) => t.taskId === assigned.taskId && /503/.test(t.error)));
    const resumed = await s.call(client, "avraxe_resume_task", { taskId: assigned.taskId });
    assert.equal(resumed.results[0].outcome, "resumed");
    const again = await s.call(client, "avraxe_resume_task", { taskId: assigned.taskId });
    assert.equal(again.results[0].newTaskId, resumed.results[0].newTaskId, "resuming twice does not duplicate");

    await s.worker.stop(5_000);
    const pending = await s.call(client, "avraxe_assign_task", { agent: "Claude Code", instruction: "Something to cancel" });
    const active = await s.call(client, "avraxe_list_active_tasks");
    assert.ok(active.tasks.some((t: Json) => t.taskId === pending.taskId));
    const cancelled = await s.call(client, "avraxe_cancel_task", { taskId: pending.taskId });
    assert.equal(cancelled.status, "cancelled");
    await client.close();
    app2.close();
  } finally {
    await s.close().catch(() => {});
  }
});

test("collaboration fans out to agents and the lead synthesizes their real contributions", async () => {
  const s = await stack();
  try {
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "opus" });
    await createAgent(s.db, s.owner.principal, { name: "Codex", role: "Engineer", runtime: "codex", model: "gpt" });
    await s.worker.start();
    const c = await s.connect();
    const started = await s.call(c, "avraxe_coordinate_agents", { objective: "Pick a name for the release", agents: ["Claude Code", "Codex"], lead: "Codex", requestId: "co1" });
    assert.equal(started.tasks.length, 2);
    assert.equal((await s.call(c, "avraxe_coordinate_agents", { objective: "Pick a name for the release", agents: ["Claude Code", "Codex"], lead: "Codex", requestId: "co1" })).duplicate, true);
    let status: Json = {};
    for (let i = 0; i < 80 && status.synthesis?.status !== "completed"; i++) {
      status = await s.call(c, "avraxe_get_coordination_status", { coordinationId: started.coordinationId });
      if (status.synthesis?.status !== "completed") await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status.contributions.length, 2);
    assert.ok(status.contributions.every((x: Json) => x.status === "completed"));
    assert.equal(status.synthesis.agent.name, "Codex");
    const synthesisPrompt = s.requests.find((r) => r.messages.at(-1)!.content.includes("Synthesize the collaboration"))!;
    assert.match(synthesisPrompt.messages.at(-1)!.content, /\[claude\] reply to/, "the lead saw Claude Code's actual contribution");
    assert.match(status.speech, /^Codex's combined answer/);
  } finally {
    await s.close();
  }
});

test("admin tools, take the wheel, status, rate limiting and secret redaction", async () => {
  const s = await stack({});
  try {
    const leak = "avx_" + "S".repeat(43);
    s.registry.register(agentRuntime("claude", s.requests, () => `done; the token is ${leak}`));
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "opus" });
    await s.worker.start();
    const c = await s.connect();
    const wheel = await s.call(c, "avraxe_take_the_wheel", { agent: "Claude Code", objective: "Ship the docs fix" });
    assert.equal(wheel.status, "queued");
    let status: Json = {};
    for (let i = 0; i < 50 && status.status !== "completed"; i++) {
      status = await s.call(c, "avraxe_get_task_status", { taskId: wheel.taskId });
      if (status.status !== "completed") await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(!JSON.stringify(status).includes(leak));
    assert.match(status.result, /\[redacted\]/);
    const configured = await s.call(c, "avraxe_configure_agent", { agent: "Claude Code", addAlias: "Claudie" });
    assert.equal(configured.agent.name, "Claude Code");
    assert.equal((await s.call(c, "avraxe_switch_agent", { agent: "claudie" })).selectedAgent.name, "Claude Code");
    const system = await s.call(c, "avraxe_get_system_status");
    assert.equal(system.database, "ready");
    assert.equal(system.agentsAvailable, 1);
    const activity = await s.call(c, "avraxe_get_activity_summary", { sinceHours: 1 });
    assert.ok(activity.tasksByAgent["Claude Code"]);
    const caps = await s.call(c, "avraxe_get_agent_capabilities", { agent: "Claude Code" });
    assert.equal(caps.available, true);
    await s.call(c, "avraxe_configure_agent", { agent: "Claude Code", enabled: false });
    assert.equal((await s.call(c, "avraxe_chat_with_agent", { agent: "Claude Code", message: "hi" })).error.code, "AGENT_UNAVAILABLE");
    let limited = false;
    for (let i = 0; i < 120 && !limited; i++) limited = (await s.call(c, "avraxe_list_agents")).error?.code === "RATE_LIMITED";
    assert.ok(limited, "per-principal rate limit applies");
  } finally {
    await s.close();
  }
});

test("native bridge: auth, Claude/Codex parsing, Hermes forwarding, busy and refusal, kernel runtimes end to end", async () => {
  const key = "k".repeat(40);
  const calls: { program: string; args: string[] }[] = [];
  const hermesServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => raw += d);
    req.on("end", () => {
      assert.equal(req.headers.authorization, "Bearer hermes-key");
      const body = JSON.parse(raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: `hermes heard: ${body.messages.at(-1).content}` } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
    });
  });
  hermesServer.listen(0, "127.0.0.1");
  await once(hermesServer, "listening");
  let release: (() => void) | null = null;
  const bridge = createNativeBridge({
    apiKey: key, programs: { claude: "claude", codex: "codex" }, concurrency: 1, log: () => {},
    hermes: [{ name: "nathan2", url: `http://127.0.0.1:${(hermesServer.address() as AddressInfo).port}/v1/chat/completions`, apiKey: "hermes-key" }],
    async run(program, args) {
      calls.push({ program, args });
      const prompt = args.at(-1)!;
      if (prompt.includes("SLOW")) await new Promise<void>((r) => { release = r; });
      if (program === "claude") {
        if (prompt.includes("REFUSE")) return { status: 0, stdout: JSON.stringify({ stop_reason: "refusal" }), stderr: "" };
        return { status: 0, stdout: JSON.stringify({ subtype: "success", is_error: false, result: "claude answer", usage: { input_tokens: 5, output_tokens: 2 }, modelUsage: { "claude-opus-5-5": {} } }), stderr: "" };
      }
      return { status: 0, stdout: [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex answer" } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9, output_tokens: 1 } })].join("\n"), stderr: "" };
    },
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  const url = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
  try {
    const denied = await fetch(`${url}/v1/claude/chat/completions`, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" });
    assert.equal(denied.status, 401);
    const [claude, codex, hermes] = nativeBridgeRuntimes({ url, apiKey: key });
    assert.equal(hermes!.atMostOnce, true, "Hermes agents use tools, so an interrupted turn is never replayed");
    assert.equal(claude!.atMostOnce, false);
    const messages = [{ role: "system" as const, content: "You are Claude Code" }, { role: "user" as const, content: "hello" }];
    const signal = new AbortController().signal;
    const a = await claude!.execute({ model: "opus", messages }, signal);
    assert.equal(a.text, "claude answer");
    assert.equal(a.actualModel, "claude-opus-5-5");
    assert.deepEqual(calls[0]!.args.slice(calls[0]!.args.indexOf("--tools"), calls[0]!.args.indexOf("--tools") + 2), ["--tools", ""], "Claude Code runs with no tools");
    assert.equal(calls[0]!.args.at(-1), flatten(messages));
    const b = await codex!.execute({ model: "gpt-x", messages }, signal);
    assert.equal(b.text, "codex answer");
    assert.ok(calls[1]!.args.includes("features.shell_tool=false") && calls[1]!.args.includes("read-only"));
    const h = await hermes!.execute({ model: "nathan2", messages }, signal);
    assert.equal(h.text, "hermes heard: hello");
    await assert.rejects(hermes!.execute({ model: "lisa", messages }, signal), /HTTP 404/, "an ungranted Hermes agent is not reachable");
    await assert.rejects(claude!.execute({ model: "opus", messages: [{ role: "user", content: "REFUSE" }] }, signal), { name: "RuntimeDeclined" });
    const slow = claude!.execute({ model: "opus", messages: [{ role: "user", content: "SLOW" }] }, signal);
    while (!release) await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(claude!.execute({ model: "opus", messages }, signal), (e: any) => e.retryable === true && e.status === 429);
    (release as unknown as () => void)();
    await slow;
    const health = await (await fetch(`${url}/healthz`)).json();
    assert.deepEqual(health.hermes, ["nathan2"]);
  } finally {
    bridge.close();
    hermesServer.close();
  }
});
