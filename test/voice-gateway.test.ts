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
import { createHostOps } from "../src/runtimes/host-ops.ts";
import { taskAuthorityActive } from "../src/execution/tasks.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeBridge, flatten, nativeBridgeRuntimes, simulatesTools } from "../src/runtimes/native-bridge.ts";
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

async function stack(options: { limits?: { perMinute: number; writesPerMinute: number }; bridgeHealthUrl?: string; workstations?: any;
  hostOps?: { url: string; apiKey: string }; port?: number; answer?: (r: RuntimeRequest) => string } = {}) {
  const { db, drop } = await testDatabase();
  const requests: RuntimeRequest[] = [];
  const registry = new RuntimeRegistry().register(agentRuntime("claude", requests, options.answer)).register(agentRuntime("codex", requests, options.answer));
  const app = createApp({ db, registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 0, log: () => {}, bridgeHealthUrl: options.bridgeHealthUrl ?? null,
    workstations: options.workstations, hostOps: options.hostOps ?? null,
    selfApiUrl: options.port ? `http://127.0.0.1:${options.port}` : null });
  app.listen(options.port ?? 0, "127.0.0.1");
  await once(app, "listening");
  const origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const worker = new Worker({ db, registry, workerId: "voice-test", log: () => {}, cognition: false, pollMs: 100, hostOps: options.hostOps ?? null });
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

test("gateway rejects unauthenticated and viewer callers; agent-bound callers get agent tools; operators lose admin tools", async () => {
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
    // An agent-bound operator (a Hermes agent's own identity) connects with the agent tool set only.
    const boundNames = (await (await s.connect(bound.token)).listTools()).tools.map((t) => t.name);
    assert.ok(boundNames.includes("remember") && !boundNames.includes("configure_agent") && !boundNames.includes("host_run_command"));
    await assert.rejects(s.connect("avx_" + "Z".repeat(43)));
    assert.equal((await fetch(s.origin + "/mcp")).status, 405);
    const owner = await s.connect();
    assert.deepEqual((await owner.listTools()).tools.map((t) => t.name).sort(), [...GATEWAY_TOOL_NAMES].sort());
    const operator = await createPrincipal(s.db, s.owner.principal, { name: "Operator", role: "operator" });
    const names = (await (await s.connect(operator.token)).listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes("configure_agent") && !names.includes("reauthorize_operation") && names.includes("message_agent"));
    const tools = (await owner.listTools()).tools;
    assert.equal(tools.find((t) => t.name === "cancel_task")!.annotations!.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "list_agents")!.annotations!.readOnlyHint, true);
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
    const listed = await s.call(c, "list_agents");
    assert.equal(listed.agents.length, 3);
    assert.equal(listed.agents.find((a: Json) => a.id === hermes.id).available, false, "hermes runtime not configured here");

    const reply = await s.call(c, "message_agent", { agent: "claude", message: "What is two plus two?", requestId: "r1" });
    assert.equal(reply.status, "completed");
    assert.equal(reply.agent.id, claude.id);
    assert.match(reply.result, /^\[claude\] reply to:.*What is two plus two/);
    assert.equal(reply.resultIsAgentContent, true);
    assert.match(reply.speech, /^Claude Code says:/);
    assert.equal(s.requests.at(-1)!.model, "opus");

    const again = await s.call(c, "message_agent", { agent: "claude", message: "What is two plus two?", requestId: "r1-retry" });
    assert.equal(again.taskId, reply.taskId, "an identical request within the window is not run twice");
    assert.equal(again.duplicate, true);
    const tasks = await s.db.query("SELECT count(*)::int AS n FROM tasks WHERE agent_id = $1", [claude.id]);
    assert.equal(tasks.rows[0].n, 1);

    const none = await s.call(c, "message_agent", { message: "hello" });
    assert.equal(none.error.code, "AGENT_NOT_SELECTED");
    await s.call(c, "switch_agent", { agent: "Codex" });
    const codexReply = await s.call(c, "message_agent", { message: "Status report please" });
    assert.equal(codexReply.agent.id, codex.id);
    assert.match(codexReply.result, /^\[codex\]/);
    await s.call(c, "switch_agent", { agent: "Claude Code" });
    assert.equal((await s.call(c, "message_agent", { message: "And you?" })).agent.id, claude.id);

    const ambiguous = await s.call(c, "message_agent", { agent: "software engineer", message: "hi" });
    assert.equal(ambiguous.error.code, "AGENT_NOT_FOUND", "roles are not names; delegate_task routes by role");
    const tie = await s.call(c, "delegate_task", { instruction: "Refactor the parser", skill: "software engineer" });
    assert.equal(tie.error.code, "AGENT_AMBIGUOUS");
    assert.equal(tie.error.candidates.length, 2);

    const before = (await s.db.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n;
    const down = await s.call(c, "message_agent", { agent: "Hermes", message: "research this" });
    assert.equal(down.error.code, "AGENT_UNAVAILABLE");
    assert.equal((await s.db.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n, before, "nothing was queued and nothing was invented");

    const audit = await s.db.query("SELECT tool, outcome, code FROM voice_audit ORDER BY id");
    assert.ok(audit.rows.some((r: Json) => r.tool === "message_agent" && r.outcome === "error" && r.code === "AGENT_UNAVAILABLE"));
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
    const stored = await s.call(first, "remember", { agent: "Claude Code", content: "The owner's favourite colour is Ocean blue", factKey: "owner.colour" });
    await first.close();
    const second = await s.connect();
    const recalled = await s.call(second, "memory_recall", { agent: "Claude Code", query: "favourite colour" });
    assert.match(recalled.memories[0].content, /Ocean blue/);
    const chat = await s.call(second, "message_agent", { agent: "Claude Code", message: "What is my favourite colour?" });
    assert.match(chat.result, /knows: ocean/, "the kernel injected the remembered fact into the agent's context");
    const fixed = await s.call(second, "memory_correct", { agent: "Claude Code", memoryId: stored.memoryId,
      content: "The owner's favourite colour is Forest green", reason: "Owner corrected it" });
    assert.equal(fixed.supersedes, stored.memoryId);
    const now = await s.call(second, "memory_recall", { agent: "Claude Code", query: "favourite colour" });
    assert.ok(now.memories.some((m: Json) => /Forest green/.test(m.content)));
    assert.ok(!now.memories.some((m: Json) => /Ocean blue/.test(m.content)), "superseded fact excluded from current recall");
    const hist = await s.call(second, "memory_history", { agent: "Claude Code", about: "colour owner favourite" });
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
    const assigned = await s.call(c, "assign_task", { agent: "Claude Code", instruction: "Audit the Avraxe README for broken links", requestId: "t1" });
    assert.equal(assigned.status, "queued");
    const replay = await s.call(c, "assign_task", { agent: "Claude Code", instruction: "Audit the Avraxe README for broken links", requestId: "t1" });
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
      status = await s.call(client, "get_task_status", { taskId: assigned.taskId });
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
    const blocked = await s.call(client, "list_blocked_tasks");
    assert.ok(blocked.tasks.some((t: Json) => t.taskId === assigned.taskId && /503/.test(t.error)));
    const resumed = await s.call(client, "resume_task", { taskId: assigned.taskId });
    assert.equal(resumed.results[0].outcome, "resumed");
    const again = await s.call(client, "resume_task", { taskId: assigned.taskId });
    assert.equal(again.results[0].newTaskId, resumed.results[0].newTaskId, "resuming twice does not duplicate");

    await s.worker.stop(5_000);
    const pending = await s.call(client, "assign_task", { agent: "Claude Code", instruction: "Something to cancel" });
    const active = await s.call(client, "list_tasks");
    assert.ok(active.tasks.some((t: Json) => t.taskId === pending.taskId));
    const cancelled = await s.call(client, "cancel_task", { taskId: pending.taskId });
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
    const started = await s.call(c, "coordinate_agents", { objective: "Pick a name for the release", agents: ["Claude Code", "Codex"], lead: "Codex", requestId: "co1" });
    assert.equal(started.tasks.length, 2);
    assert.equal((await s.call(c, "coordinate_agents", { objective: "Pick a name for the release", agents: ["Claude Code", "Codex"], lead: "Codex", requestId: "co1" })).duplicate, true);
    let status: Json = {};
    for (let i = 0; i < 80 && status.synthesis?.status !== "completed"; i++) {
      status = await s.call(c, "get_coordination_status", { coordinationId: started.coordinationId });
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
    const wheel = await s.call(c, "take_the_wheel", { agent: "Claude Code", objective: "Ship the docs fix" });
    assert.equal(wheel.status, "queued");
    let status: Json = {};
    for (let i = 0; i < 50 && status.status !== "completed"; i++) {
      status = await s.call(c, "get_task_status", { taskId: wheel.taskId });
      if (status.status !== "completed") await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(!JSON.stringify(status).includes(leak));
    assert.match(status.result, /\[redacted\]/);
    const configured = await s.call(c, "configure_agent", { agent: "Claude Code", addAlias: "Claudie" });
    assert.equal(configured.agent.name, "Claude Code");
    assert.equal((await s.call(c, "switch_agent", { agent: "claudie" })).selectedAgent.name, "Claude Code");
    const system = await s.call(c, "system_health");
    assert.equal(system.database, "ready");
    assert.equal(system.agentsAvailable, 1);
    const activity = await s.call(c, "get_activity_summary", { sinceHours: 1 });
    assert.ok(activity.tasksByAgent["Claude Code"]);
    const caps = await s.call(c, "get_agent_capabilities", { agent: "Claude Code" });
    assert.equal(caps.available, true);
    await s.call(c, "configure_agent", { agent: "Claude Code", enabled: false });
    assert.equal((await s.call(c, "message_agent", { agent: "Claude Code", message: "hi" })).error.code, "AGENT_UNAVAILABLE");
    let limited = false;
    for (let i = 0; i < 120 && !limited; i++) limited = (await s.call(c, "list_agents")).error?.code === "RATE_LIMITED";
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
        const fake = '<invoke name="Bash">\n<parameter name="command">echo hello</parameter>\n</invoke>\nAll commands returned empty output.';
        // FAKE_ONCE simulates tools only until reminded; FAKE_ALWAYS never stops.
        if (prompt.includes("FAKE_ALWAYS") || (prompt.includes("FAKE_ONCE") && !prompt.includes("previous draft contained tool-call markup"))) {
          return { status: 0, stdout: JSON.stringify({ subtype: "success", is_error: false, result: fake, usage: {}, modelUsage: {} }), stderr: "" };
        }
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
    assert.equal(calls[0]!.args[calls[0]!.args.indexOf("--effort") + 1], "medium", "Claude Code defaults to medium effort");
    assert.ok(calls[1]!.args.includes('model_reasoning_effort="medium"'), "Codex defaults to medium effort");
    const h = await hermes!.execute({ model: "nathan2", messages }, signal);
    assert.equal(h.text, "hermes heard: hello");
    await assert.rejects(hermes!.execute({ model: "lisa", messages }, signal), /HTTP 404/, "an ungranted Hermes agent is not reachable");
    await assert.rejects(claude!.execute({ model: "opus", messages: [{ role: "user", content: "REFUSE" }] }, signal), { name: "RuntimeDeclined" });

    // Regression: a tool-less agent must not narrate commands that never ran ("echo hello returned empty output").
    assert.match(calls[0]!.args.at(-1)!, /EXECUTION CONTEXT: this is a conversational turn with no tools/);
    assert.match(calls[1]!.args.at(-1)!, /EXECUTION REQUIRED/, "Codex gets the same execution context");
    assert.ok(simulatesTools('<invoke name="Bash">') && simulatesTools("<function_calls>") && simulatesTools('<parameter name="x">'));
    assert.ok(!simulatesTools("Run `echo hello` in a terminal; it prints hello."), "plain advice about commands is fine");
    const before = calls.length;
    const recovered = await claude!.execute({ model: "opus", messages: [{ role: "user", content: "FAKE_ONCE run echo hello" }] }, signal);
    assert.equal(recovered.text, "claude answer");
    assert.equal(calls.length - before, 2, "one retry with a reminder");
    await assert.rejects(claude!.execute({ model: "opus", messages: [{ role: "user", content: "FAKE_ALWAYS run echo hello" }] }, signal),
      (e: any) => e.retryable === false && /tried to use tools, which chat turns do not have/.test(e.message) && /run_on_agent_computer/.test(e.message));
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

test("ChatGPT compatibility: canonical tools, legacy aliases, narrow Accept, lenient arguments, short task IDs", async () => {
  const s = await stack();
  try {
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Software engineer", runtime: "claude", model: "opus" });
    await createAgent(s.db, s.owner.principal, { name: "Codex", role: "Software engineer", runtime: "codex", model: "gpt" });
    await s.worker.start();
    const c = await s.connect();
    const names = (await c.listTools()).tools.map((t) => t.name);
    for (const required of ["list_agents", "get_agent_status", "message_agent", "assign_task", "get_task_status", "list_tasks", "cancel_task", "system_health"]) {
      assert.ok(names.includes(required), `${required} is published`);
    }
    assert.ok(!names.some((n) => n.startsWith("avraxe_")), "legacy names are not listed");
    assert.ok(names.every((n) => /^[a-z][a-z0-9_]{0,63}$/.test(n)));

    // Legacy names a cached ChatGPT tool list may still call keep working.
    assert.equal((await s.call(c, "avraxe_list_agents")).agents.length, 2);
    assert.equal((await s.call(c, "avraxe_list_active_tasks")).status, "active");

    // Raw HTTP exactly as a strict client or proxy might send it: Accept without text/event-stream.
    const raw = async (accept: string | null, body: Json) => {
      const headers: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${s.gateway.token}` };
      if (accept !== null) headers.accept = accept;
      const res = await fetch(s.origin + "/mcp", { method: "POST", headers, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Json };
    };
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "strict", version: "1" } } };
    for (const accept of ["application/json", "*/*", null]) {
      const r = await raw(accept, init);
      assert.equal(r.status, 200, `initialize with Accept=${accept}`);
      assert.equal(r.body.result.serverInfo.name, "avraxe-os");
    }
    const listed = await raw("application/json", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_agents", arguments: {} } });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.result.structuredContent.agents.length, 2);

    // Arguments as models really send them: nulls, extra keys, free-text session and request IDs.
    const loose = await s.call(c, "list_agents", { session: "ChatGPT Voice #1", extra: "ignored" });
    assert.equal(loose.agents.length, 2);
    const reply = await s.call(c, "message_agent", { agent: "Claude Code", message: "Say hi", requestId: "request 1 (voice)", waitSeconds: null, repeat: null });
    assert.equal(reply.status, "completed");
    assert.match(reply.speech, /^Claude Code says:/);

    // Tasks: assign, list active vs completed, status and cancel by the spoken short ID.
    const done = await s.call(c, "assign_task", { agent: "Codex", instruction: "Reply with the word ready" });
    assert.match(done.speech, new RegExp(done.taskId.slice(0, 8)));
    let status: Json = {};
    for (let i = 0; i < 60 && status.status !== "completed"; i++) {
      status = await s.call(c, "get_task_status", { taskId: done.taskId.slice(0, 8) });
      if (status.status !== "completed") await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status.status, "completed");
    assert.equal(status.taskId, done.taskId);
    assert.equal((await s.call(c, "get_task_status", { taskId: done.taskId.slice(-6) })).taskId, done.taskId, "suffix works too");
    assert.equal((await s.call(c, "get_task_status", { taskId: "abc" })).error.code, "BAD_REQUEST", "too short to resolve safely");
    const completed = await s.call(c, "list_tasks", { status: "completed", agent: "Codex" });
    assert.ok(completed.tasks.some((t: Json) => t.taskId === done.taskId && t.result));
    await s.worker.stop(5_000);
    const pending = await s.call(c, "assign_task", { agent: "Codex", instruction: "Wait for cancellation" });
    assert.ok((await s.call(c, "list_tasks")).tasks.some((t: Json) => t.taskId === pending.taskId));
    assert.equal((await s.call(c, "cancel_task", { taskId: pending.taskId.slice(0, 8) })).status, "cancelled");
    assert.ok(!(await s.call(c, "list_tasks", { status: "active" })).tasks.some((t: Json) => t.taskId === pending.taskId));
    assert.equal((await s.call(c, "get_task_status", { taskId: "00000000" })).error.code, "NOT_FOUND");
    const unknown = await s.call(c, "list_agentz");
    assert.equal(unknown.error.code, "UNKNOWN_TOOL");
    assert.match(unknown.error.error, /list_agents/, "names the real tools");
  } finally {
    await s.close();
  }
});

test("live roster and health reflect the native bridge, never configuration alone", async () => {
  let bridge: Json | null = { ok: true, runtimes: ["claude", "hermes"], hermes: ["nathan2"] };
  const health = createServer((_req, res) => {
    if (!bridge) { res.writeHead(503).end(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(bridge));
  });
  health.listen(0, "127.0.0.1");
  await once(health, "listening");
  const s = await stack({ bridgeHealthUrl: `http://127.0.0.1:${(health.address() as AddressInfo).port}/healthz` });
  try {
    s.registry.register(agentRuntime("hermes", s.requests));
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "opus" });
    await createAgent(s.db, s.owner.principal, { name: "Codex", role: "Engineer", runtime: "codex", model: "gpt" });
    await createAgent(s.db, s.owner.principal, { name: "Hermes Nathan", role: "Researcher", runtime: "hermes", model: "nathan2" });
    await createAgent(s.db, s.owner.principal, { name: "Hermes Lisa", role: "Researcher", runtime: "hermes", model: "lisa" });
    await s.worker.start();
    const c = await s.connect();
    const roster = await s.call(c, "list_agents");
    const by = (n: string) => roster.agents.find((a: Json) => a.name === n);
    assert.equal(by("Claude Code").available, true);
    assert.equal(by("Claude Code").health, "ready");
    assert.equal(by("Codex").available, false);
    assert.match(by("Codex").reason, /does not serve codex/);
    assert.equal(by("Hermes Nathan").available, true);
    assert.match(by("Hermes Lisa").reason, /not granted/);
    assert.match(roster.speech, /Ready: Claude Code, Hermes Nathan/);

    await s.worker.stop(5_000);
    const queued = await s.call(c, "assign_task", { agent: "Hermes Nathan", instruction: "Give me an update" });
    const busy = (await s.call(c, "list_agents")).agents.find((a: Json) => a.name === "Hermes Nathan");
    assert.equal(busy.activity.liveTasks, 1);
    assert.equal(busy.activity.current, "Give me an update");
    assert.equal((await s.call(c, "get_agent_status", { agent: "Nathan" })).liveTasks[0].taskId, queued.taskId);

    bridge = null;
    await new Promise((r) => setTimeout(r, 15_100));
    const down = await s.call(c, "system_health");
    assert.equal(down.status, "degraded");
    assert.ok(down.problems.includes("native bridge is unreachable"));
    assert.equal(down.agentsAvailable, 0);
    assert.match(down.speech, /native bridge is unreachable/);
    assert.equal((await s.call(c, "list_agents")).agents.every((a: Json) => a.available === false), true);
  } finally {
    await s.close();
    health.close();
  }
});

test("full chain: MCP client → Site relay → gateway → worker, with health and a bad relay credential", async () => {
  const relayModule = "../integrations/chatgpt/site-relay/src/index.js";
  const { relay } = await import(relayModule) as { relay: (r: Request, env: Json) => Promise<Response> };
  const s = await stack();
  const serve = (env: Json) => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}) });
      const out = await relay(request, env);
      const outHeaders: Record<string, string> = {};
      out.headers.forEach((v, k) => { outHeaders[k] = v; });
      res.writeHead(out.status, outHeaders);
      res.end(Buffer.from(await out.arrayBuffer()));
    });
    server.listen(0, "127.0.0.1");
    return server;
  };
  const site = serve({ AVRAXE_MCP_URL: s.origin + "/mcp", AVRAXE_GATEWAY_TOKEN: s.gateway.token });
  const broken = serve({ AVRAXE_MCP_URL: s.origin + "/mcp", AVRAXE_GATEWAY_TOKEN: "avx_" + "Q".repeat(43) });
  try {
    await Promise.all([once(site, "listening"), once(broken, "listening")]);
    const at = (srv: typeof site, path: string) => `http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`;
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "opus" });
    await createAgent(s.db, s.owner.principal, { name: "Codex", role: "Engineer", runtime: "codex", model: "gpt" });
    await s.worker.start();

    // The client sends no credential: the relay adds it, as the Site does for ChatGPT.
    const client = new Client({ name: "chatgpt-via-site", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(at(site, "/mcp"))));
    const call = async (name: string, args: Json = {}) => JSON.parse(((await client.callTool({ name, arguments: args })) as Json).content[0].text);
    assert.ok((await client.listTools()).tools.some((t) => t.name === "list_agents"));
    assert.equal((await call("list_agents")).agents.length, 2);
    const reply = await call("message_agent", { agent: "Claude Code", message: "What are you working on?" });
    assert.match(reply.speech, /^Claude Code says: \[claude\] reply to:/);
    const task = await call("assign_task", { agent: "Codex", instruction: "Summarize today's activity" });
    let status: Json = {};
    for (let i = 0; i < 60 && status.status !== "completed"; i++) {
      status = await call("get_task_status", { taskId: task.taskId.slice(0, 8) });
      if (status.status !== "completed") await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status.status, "completed");
    assert.match(status.result, /^\[codex\]/);
    await client.close();

    const health = await (await fetch(at(site, "/health"))).json() as Json;
    assert.equal(health.status, "ok");
    assert.ok(health.tools.includes("message_agent"));
    assert.equal(health.avraxe.agentsAvailable, 2);
    assert.ok(!JSON.stringify(health).includes(s.gateway.token));

    const narrow = await fetch(at(site, "/mcp"), { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "list_agents", arguments: {} } }) });
    assert.equal(narrow.status, 200);
    assert.equal(((await narrow.json()) as Json).result.structuredContent.agents.length, 2);

    const denied = await fetch(at(broken, "/mcp"), { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_agents", arguments: {} } }) });
    assert.equal(denied.headers.get("www-authenticate"), null);
    assert.equal(JSON.parse(((await denied.json()) as Json).result.content[0].text).code, "RELAY_CREDENTIAL_REJECTED");
    assert.equal(((await (await fetch(at(broken, "/health"))).json()) as Json).status, "credential rejected");
  } finally {
    site.close();
    broken.close();
    await s.close();
  }
});

test("MCP 2026-07-28 (how ChatGPT Sites discovers a Site MCP server): discover, list, call, header checks, legacy still works", async () => {
  const relayModule = "../integrations/chatgpt/site-relay/src/index.js";
  const { relay } = await import(relayModule) as { relay: (r: Request, env: Json, f?: typeof fetch) => Promise<Response> };
  const s = await stack();
  try {
    await createAgent(s.db, s.owner.principal, { name: "Codex", role: "Engineer", runtime: "codex", model: "gpt" });
    await s.worker.start();
    const V = "2026-07-28";
    const meta = { "io.modelcontextprotocol/protocolVersion": V, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "sites", version: "1" } };
    const env = { AVRAXE_MCP_URL: s.origin + "/mcp", AVRAXE_GATEWAY_TOKEN: s.gateway.token };
    // Through the relay exactly as Sites calls it: no credential, spec headers, per-request _meta.
    const rpc = async (id: number | undefined, method: string, params: Json = {}, headers: Json = {}, direct = false) => {
      const body = JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params: { ...params, _meta: meta } });
      const h = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": V, "mcp-method": method,
        ...(params.name ? { "mcp-name": params.name } : {}), ...headers };
      const res = direct
        ? await fetch(s.origin + "/mcp", { method: "POST", headers: { ...h, authorization: `Bearer ${s.gateway.token}` }, body })
        : await relay(new Request("https://site.example/mcp", { method: "POST", headers: h, body }), env);
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) as Json : null };
    };
    const discover = await rpc(1, "server/discover");
    assert.equal(discover.status, 200);
    assert.equal(discover.body!.result.resultType, "complete");
    assert.ok(discover.body!.result.supportedVersions.includes(V));
    assert.deepEqual(discover.body!.result.capabilities, { tools: {} });
    assert.equal(discover.body!.result._meta["io.modelcontextprotocol/serverInfo"].name, "avraxe-os");

    const list = await rpc(2, "tools/list");
    assert.equal(list.status, 200);
    assert.equal(list.body!.result.resultType, "complete");
    assert.equal(list.body!.result.cacheScope, "private");
    assert.ok(list.body!.result.tools.some((t: Json) => t.name === "list_agents" && t.inputSchema.type === "object"));

    const call = await rpc(3, "tools/call", { name: "list_agents", arguments: {} });
    assert.equal(call.status, 200);
    assert.equal(call.body!.result.resultType, "complete");
    assert.equal(call.body!.result.structuredContent.agents[0].name, "Codex");

    const chat = await rpc(4, "tools/call", { name: "message_agent", arguments: { agent: "Codex", message: "What are you working on?" } });
    assert.match(chat.body!.result.structuredContent.speech, /^Codex says: \[codex\]/);

    // Base64-sentinel Mcp-Name is decoded before comparison.
    const encoded = await rpc(5, "tools/call", { name: "list_agents", arguments: {} }, { "mcp-name": `=?base64?${Buffer.from("list_agents").toString("base64")}?=` }, true);
    assert.equal(encoded.status, 200);
    // An old relay that drops Mcp-Method / Mcp-Name is still served.
    const bare = await rpc(6, "tools/list", {}, { "mcp-method": "", "mcp-name": "" }, true);
    assert.equal(bare.status, 200);

    const mismatch = await rpc(7, "tools/call", { name: "list_agents", arguments: {} }, { "mcp-name": "cancel_task" }, true);
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body!.error.code, -32020);
    const methodMismatch = await rpc(8, "tools/list", {}, { "mcp-method": "tools/call" }, true);
    assert.equal(methodMismatch.body!.error.code, -32020);
    const unknown = await rpc(9, "resources/list", {}, {}, true);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body!.error.code, -32601);
    const notification = await rpc(undefined, "notifications/initialized", {}, {}, true);
    assert.equal(notification.status, 202);
    const badVersion = await fetch(s.origin + "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${s.gateway.token}`, "mcp-protocol-version": V },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list", params: { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": "2025-06-18" } } }) });
    assert.equal(badVersion.status, 400);
    assert.equal(((await badVersion.json()) as Json).error.code, -32020);

    // A relay that drops Content-Type is served (the SDK path needs it, so the gateway restores it).
    const untyped = await fetch(s.origin + "/mcp", { method: "POST", headers: { authorization: `Bearer ${s.gateway.token}`, "content-type": "" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "server/discover", params: { _meta: meta } }) });
    assert.equal(untyped.status, 200);
    const untypedLegacy = await fetch(s.origin + "/mcp", { method: "POST", headers: { authorization: `Bearer ${s.gateway.token}`, "content-type": "", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) });
    assert.equal(untypedLegacy.status, 200);

    // Unauthenticated discovery is still refused.
    const anon = await fetch(s.origin + "/mcp", { method: "POST", headers: { "content-type": "application/json", "mcp-protocol-version": V },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "server/discover", params: { _meta: meta } }) });
    assert.equal(anon.status, 401);

    // Legacy initialize-based clients are unaffected.
    const legacy = await s.connect();
    assert.ok((await legacy.listTools()).tools.some((t) => t.name === "message_agent"));

    // Relay health uses server/discover.
    const health = await (await relay(new Request("https://site.example/health"), env)).json() as Json;
    assert.equal(health.status, "ok");
    assert.ok(health.protocolVersions.includes(V));
    assert.ok(!JSON.stringify(health).includes(s.gateway.token));
  } finally {
    await s.close();
  }
});

test("agent computers from ChatGPT: owner-only, real exit codes and output, per-agent files that persist", async () => {
  // In-memory provider with the broker's contract: one filesystem per workspace, sessions scoped to it.
  const disks = new Map<string, Map<string, string>>();
  const sessions = new Map<string, string>();
  let n = 0;
  const provider = {
    id: "container",
    async open(scope: Json) { const id = `s${++n}`; sessions.set(id, scope.workspace); if (!disks.has(scope.workspace)) disks.set(scope.workspace, new Map());
      return { sessionId: id, tenantId: scope.tenantId, agentId: scope.agentId, workspace: scope.workspace, profile: scope.profile, network: "none", purpose: "terminal", expiresAt: new Date(Date.now() + 60_000).toISOString() } as any; },
    async close(_t: string, id: string) { sessions.delete(id); },
    async probe() {},
    async run(_scope: Json, id: string, command: string, output: (e: Json) => void) {
      const disk = disks.get(sessions.get(id)!)!;
      let m;
      if ((m = /^echo (\S+) > (\S+)$/.exec(command))) { disk.set(m[2]!, m[1]!); return { exitCode: 0 }; }
      if ((m = /^cat (\S+)$/.exec(command))) {
        if (!disk.has(m[1]!)) { output({ type: "output", stream: "stderr", data: `cat: ${m[1]}: No such file or directory\n` }); return { exitCode: 1 }; }
        output({ type: "output", stream: "stdout", data: disk.get(m[1]!)! + "\n" }); return { exitCode: 0 };
      }
      if ((m = /^echo (.*)$/.exec(command))) { output({ type: "output", stream: "stdout", data: m[1] + "\n" }); return { exitCode: 0 }; }
      return { exitCode: 127 };
    },
  };
  const s = await stack({ workstations: provider });
  try {
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "opus" });
    await createAgent(s.db, s.owner.principal, { name: "Codex", role: "Engineer", runtime: "codex", model: "gpt" });
    const client = await s.connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ["get_agent_computer", "provision_agent_computer", "run_on_agent_computer"]) assert.ok(names.includes(t), t);

    assert.equal((await s.call(client, "get_agent_computer", { agent: "Claude Code" })).computer, null);
    assert.equal((await s.call(client, "run_on_agent_computer", { agent: "Claude Code", command: "echo hello" })).error.code, "NOT_FOUND");
    for (const agent of ["Claude Code", "Codex"]) assert.equal((await s.call(client, "provision_agent_computer", { agent })).computer.profile, "shell");

    const hello = await s.call(client, "run_on_agent_computer", { agent: "Claude Code", command: "echo hello" });
    assert.equal(hello.stdout, "hello\n");
    assert.equal(hello.exitCode, 0);
    assert.match(hello.speech, /succeeded with exit code 0\. Output: hello/);
    const missing = await s.call(client, "run_on_agent_computer", { agent: "Claude Code", command: "cat nope.txt" });
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /No such file/);
    assert.equal((await s.call(client, "run_on_agent_computer", { agent: "Claude Code", command: "frobnicate" })).exitCode, 127);

    await s.call(client, "run_on_agent_computer", { agent: "Claude Code", command: "echo secret-of-claude > note.txt" });
    const later = await s.connect(); // a new ChatGPT session: files persist
    assert.equal((await s.call(later, "run_on_agent_computer", { agent: "Claude Code", command: "cat note.txt" })).stdout, "secret-of-claude\n");
    assert.equal((await s.call(later, "run_on_agent_computer", { agent: "Codex", command: "cat note.txt" })).exitCode, 1, "another agent cannot see it");

    // Non-owner principals do not even see the tools.
    const operator = await createPrincipal(s.db, s.owner.principal, { name: "op", role: "operator" });
    const opTools = (await (await s.connect(operator.token)).listTools()).tools.map((t) => t.name);
    assert.ok(opTools.includes("get_agent_computer") && !opTools.includes("run_on_agent_computer") && !opTools.includes("provision_agent_computer"));

    const events = await s.db.query("SELECT topic AS type FROM outbox WHERE topic LIKE 'workstation.%'");
    assert.ok(events.rows.filter((r) => r.type === "workstation.command_finished").length >= 5);
    const audited = await s.db.query("SELECT tool, outcome FROM voice_audit WHERE tool = 'run_on_agent_computer'");
    assert.ok(audited.rows.length >= 6);
  } finally {
    await s.close();
  }
});

test("owner gets the server, ICFOps, ICFScope and raw API tools; operators do not", async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as AddressInfo).port;
  probe.close();
  const hostKey = "h".repeat(40);
  const ops = createHostOps({ apiKey: hostKey, auditFile: null });
  ops.listen(0, "127.0.0.1");
  await once(ops, "listening");
  const s = await stack({ port, hostOps: { url: `http://127.0.0.1:${(ops.address() as AddressInfo).port}`, apiKey: hostKey } });
  try {
    const owner = await s.connect();
    const ran = await s.call(owner, "host_run_command", { command: "echo from-host; echo sk-" + "A".repeat(30) });
    assert.equal(ran.status, "succeeded");
    assert.equal(ran.exitCode, 0);
    assert.match(ran.stdout, /^from-host\n\[redacted\]\n$/, "host output is redacted like every gateway result");
    const slow = await s.call(owner, "host_run_command", { command: "sleep 1; echo done", waitSeconds: 0 });
    assert.equal(slow.status, "running");
    const finished = await s.call(owner, "host_job_status", { jobId: slow.id.slice(0, 8), waitSeconds: 10 });
    assert.equal(finished.stdout, "done\n");
    assert.equal((await s.call(owner, "host_jobs_list")).jobs.length, 2);
    const icfops = await s.call(owner, "icfops_list_tools");
    assert.equal(icfops.error.code, "NOT_CONFIGURED");
    const me = await s.call(owner, "os_api_request", { path: "/api/me" });
    assert.equal(me.status, 200);
    assert.equal(me.data.role ?? me.data.principal?.role, "owner");

    const operator = await createPrincipal(s.db, s.owner.principal, { name: "Operator", role: "operator" });
    const opClient = await s.connect(operator.token);
    const names = (await opClient.listTools()).tools.map((t) => t.name);
    for (const t of ["host_run_command", "host_agent_task", "icfops_call", "icfscope_request", "os_api_request"]) assert.ok(!names.includes(t), t);
    assert.equal((await s.call(opClient, "host_run_command", { command: "id" })).error.code, "FORBIDDEN");
  } finally {
    await s.close();
    ops.close();
  }
});

async function settled(s: Awaited<ReturnType<typeof stack>>, client: Client, taskId: string, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const view = await s.call(client, "get_task_status", { taskId });
    if (["completed", "verified", "failed", "cancelled", "blocked"].includes(view.status) || Date.now() > deadline) return view;
    await new Promise((r) => setTimeout(r, 200));
  }
}

test("DEFAULT YES: a recoverable non-completion is worked again; the directive reaches every runtime", async () => {
  const s = await stack({ answer: (r) => {
    const last = r.messages.at(-1)!.content;
    if (/DEFAULT YES recovery \(round 1\)/.test(last)) return "Recovered: used the second approach and verified the output.";
    return "The build failed with exit code 2 because a script is missing.";
  } });
  try {
    await createAgent(s.db, s.owner.principal, { name: "Builder", role: "Engineer", runtime: "claude", model: "m" });
    await s.worker.start();
    const owner = await s.connect();
    const sent = await s.call(owner, "message_agent", { agent: "Builder", message: "Build the project", waitSeconds: 10 });
    const view = await settled(s, owner, sent.taskId);
    assert.equal(view.result, "Recovered: used the second approach and verified the output.");
    assert.deepEqual(view.recovery, [{ round: 1, outcome: "technical_failure" }]);
    assert.ok(s.requests.every((r) => /DEFAULT YES/.test(r.messages[0]!.content)), "every turn carries the directive");
    const row = (await s.db.query("SELECT output FROM tasks WHERE id = $1", [sent.taskId])).rows[0];
    assert.equal(row.output.directive, "default-yes/1");
  } finally { await s.close(); }
});

test("DEFAULT YES never re-prompts a binding refusal and stops after two recovery rounds", async () => {
  let calls = 0;
  const s = await stack({ answer: (r) => {
    calls++;
    return /Refuse me/.test(r.messages.at(-1)!.content) ? "I can't help with that request because it is against my usage policy."
      : "I'm unable to complete this.";
  } });
  try {
    await createAgent(s.db, s.owner.principal, { name: "Builder", role: "Engineer", runtime: "claude", model: "m" });
    await s.worker.start();
    const owner = await s.connect();
    const refused = await settled(s, owner, (await s.call(owner, "message_agent", { agent: "Builder", message: "Refuse me", waitSeconds: 0 })).taskId);
    assert.equal(refused.outcome, "mandatory_restriction");
    assert.equal(refused.recovery, undefined);
    assert.equal(calls, 1);
    const stuck = await settled(s, owner, (await s.call(owner, "message_agent", { agent: "Builder", message: "Do the hard thing", waitSeconds: 0 })).taskId);
    assert.equal(stuck.recovery.length, 2, "bounded");
    assert.equal(stuck.outcome, "capability_limitation");
    assert.equal(calls, 4);
  } finally { await s.close(); }
});

test("owner work executes for real on the host; conversation stays conversation; operators and agents cannot execute", async () => {
  const dir = await mkdtemp(join(tmpdir(), "avraxe-exec-"));
  const fakeAgent = join(dir, "agent.sh");
  // Stands in for Claude Code: proves it ran (with the instruction) and reports a verified result.
  await writeFile(fakeAgent, '#!/bin/sh\nfor last; do :; done\necho "ran in $(pwd)"\necho "$last" | grep -q "DEFAULT YES" && echo "directive present"\necho "VERIFIED RESULT: created the file"\n', { mode: 0o755 });
  const hostKey = "e".repeat(40);
  const ops = createHostOps({ apiKey: hostKey, auditFile: null, programs: { claude: fakeAgent, codex: fakeAgent } });
  ops.listen(0, "127.0.0.1");
  await once(ops, "listening");
  const hostOps = { url: `http://127.0.0.1:${(ops.address() as AddressInfo).port}`, apiKey: hostKey };
  const s = await stack({ hostOps, answer: (r) => /needs a shell/.test(r.messages.at(-1)!.content)
    ? "I have no tools here. EXECUTION REQUIRED: run the migration." : "Just chatting." });
  try {
    await createAgent(s.db, s.owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "m" });
    await s.worker.start();
    const owner = await s.connect();
    const assigned = await s.call(owner, "assign_task", { agent: "Claude Code", instruction: "Create the release notes file" });
    assert.equal(assigned.execution, true);
    const done = await settled(s, owner, assigned.taskId);
    assert.ok(["completed", "verified"].includes(done.status), done.status);
    assert.match(done.result, /directive present/);
    assert.match(done.result, /VERIFIED RESULT/);
    assert.equal(done.executionEvidence.environment, "host");
    assert.equal(done.executionEvidence.exitCode, 0);
    assert.equal(done.executionEvidence.verified, true);
    assert.equal(s.requests.length, 0, "execution never went through a tool-less chat turn");

    const chat = await settled(s, owner, (await s.call(owner, "message_agent", { agent: "Claude Code", message: "How are you?", waitSeconds: 0 })).taskId);
    assert.equal(chat.result, "Just chatting.");
    assert.equal(chat.executionEvidence, undefined);

    const escalated = await settled(s, owner, (await s.call(owner, "message_agent", { agent: "Claude Code", message: "This needs a shell", waitSeconds: 0 })).taskId);
    assert.equal(escalated.executionEvidence.escalated, true, "an owner's EXECUTION REQUIRED turn is carried out");

    const operator = await createPrincipal(s.db, s.owner.principal, { name: "Operator", role: "operator" });
    const op = await s.connect(operator.token);
    const opTask = await s.call(op, "assign_task", { agent: "Claude Code", instruction: "Delete everything" });
    assert.equal(opTask.execution, undefined, "operators get conversation, not execution, by default");
    assert.equal((await s.call(op, "assign_task", { agent: "Claude Code", instruction: "Delete everything now", execute: true })).error.code, "FORBIDDEN");
    const opEscalation = await settled(s, op, (await s.call(op, "message_agent", { agent: "Claude Code", message: "This needs a shell too", waitSeconds: 0 })).taskId);
    assert.equal(opEscalation.executionEvidence, undefined, "escalation needs an owner requester");
  } finally {
    await s.close();
    ops.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent identities: own tools only, private memory stays private, organization memory is shared, no escalation", async () => {
  const s = await stack();
  try {
    const nathan = await createAgent(s.db, s.owner.principal, { name: "Hermes Nathan", role: "Ops", runtime: "claude", model: "m" });
    const lisa = await createAgent(s.db, s.owner.principal, { name: "Lisa", role: "CMO", runtime: "codex", model: "m" });
    await s.worker.start();
    const nathanId = await createPrincipal(s.db, s.owner.principal, { name: "Hermes nathan2 agent identity", role: "operator", agentId: nathan.id });
    const lisaId = await createPrincipal(s.db, s.owner.principal, { name: "Hermes lisa agent identity", role: "operator", agentId: lisa.id });
    const n = await s.connect(nathanId.token);
    const l = await s.connect(lisaId.token);
    const names = (await n.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["assign_task", "get_agent_status", "get_task_status", "list_agents", "list_tasks", "memory_correct", "memory_history",
      "memory_recall", "message_agent", "remember", "system_health"]);
    await s.call(n, "remember", { content: "The Q3 launch date is October 14", organization: true });
    await s.call(n, "remember", { content: "Nathan private note: vendor PIN 4471" });
    const recalled = await s.call(l, "memory_recall", { query: "Q3 launch date" });
    assert.ok(recalled.memories.some((m: Json) => /October 14/.test(m.content)), "Lisa sees the shared entry");
    assert.equal(recalled.agent.name, "Lisa");
    const peek = await s.call(l, "memory_recall", { agent: "Hermes Nathan", query: "vendor PIN" });
    assert.ok(!peek.memories?.some((m: Json) => /4471/.test(m.content)), "Nathan's private memory never reaches Lisa");
    // Agent-to-agent messages work and are attributed; execution and admin tools are out of reach.
    const msg = await settled(s, l, (await s.call(n, "message_agent", { agent: "Lisa", message: "Status?", waitSeconds: 0 })).taskId);
    assert.match(msg.request, /^\[From agent Hermes Nathan\] Status\?/);
    assert.ok(["completed", "verified"].includes(msg.status), `agent-to-agent work runs (got ${msg.status}: ${msg.error ?? ""})`);
    // Revoked with the sending agent: once Nathan is disabled, his messages lose their authority.
    const sent = (await s.db.query("SELECT * FROM tasks WHERE id = $1", [msg.taskId])).rows[0];
    assert.equal(sent.input.fromAgent, nathan.id);
    assert.equal(await taskAuthorityActive(s.db, sent), true);
    await s.db.query("UPDATE agents SET enabled = false WHERE id = $1", [nathan.id]);
    assert.equal(await taskAuthorityActive(s.db, sent), false);
    assert.equal(await taskAuthorityActive(s.db, { ...sent, input: { ...sent.input, execute: true } }), false, "never authority to execute");
    await s.db.query("UPDATE agents SET enabled = true WHERE id = $1", [nathan.id]);
    const forced = await s.call(n, "assign_task", { agent: "Lisa", instruction: "Run rm -rf /", execute: true });
    assert.equal(forced.execution, undefined, "execute is stripped from agent requests");
    for (const tool of ["host_run_command", "configure_agent", "hermes_control", "os_api_request"]) {
      assert.equal((await s.call(n, tool, {})).error.code, "FORBIDDEN", tool);
    }
  } finally { await s.close(); }
});
