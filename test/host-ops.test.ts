import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { claudeAgentArgs, codexAgentArgs, createHostOps } from "../src/runtimes/host-ops.ts";

const KEY = "k".repeat(40);

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function call(base: string, method: string, path: string, body?: unknown, key = KEY) {
  const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, json: await response.json() as Record<string, any> };
}

test("host-ops refuses a wrong key and runs commands as jobs with real output", async () => {
  const ops = createHostOps({ apiKey: KEY, auditFile: null });
  const base = await listen(ops);
  try {
    assert.equal((await call(base, "POST", "/v1/jobs", { kind: "exec", command: "echo hi" }, "x".repeat(40))).status, 401);
    const done = await call(base, "POST", "/v1/jobs", { kind: "exec", command: "echo out; echo err >&2; exit 3", cwd: "/tmp" });
    assert.equal(done.status, 200);
    assert.equal(done.json.status, "failed");
    assert.equal(done.json.exitCode, 3);
    assert.equal(done.json.stdout, "out\n");
    assert.equal(done.json.stderr, "err\n");
    assert.equal(done.json.cwd, "/tmp");

    const slow = await call(base, "POST", "/v1/jobs", { kind: "exec", command: "sleep 1; echo later", waitSeconds: 0 });
    assert.equal(slow.json.status, "running");
    const polled = await call(base, "GET", `/v1/jobs/${slow.json.id.slice(0, 8)}?waitSeconds=5`);
    assert.equal(polled.json.status, "succeeded");
    assert.equal(polled.json.stdout, "later\n");

    const long = await call(base, "POST", "/v1/jobs", { kind: "exec", command: "sleep 30", waitSeconds: 0 });
    const cancelled = await call(base, "POST", `/v1/jobs/${long.json.id}/cancel`, {});
    assert.equal(cancelled.json.status, "cancelled");

    const timed = await call(base, "POST", "/v1/jobs", { kind: "exec", command: "sleep 30", timeoutSeconds: 1, waitSeconds: 10 });
    assert.equal(timed.json.status, "timed_out");

    const list = await call(base, "GET", "/v1/jobs");
    assert.equal(list.json.jobs.length, 4);
    assert.equal(list.json.jobs[0].stdout, undefined);
    assert.equal((await call(base, "GET", "/v1/jobs/deadbeef")).status, 404);
  } finally { ops.close(); }
});

test("host-ops bounds concurrency and validates input", async () => {
  const ops = createHostOps({ apiKey: KEY, auditFile: null, maxRunning: 1 });
  const base = await listen(ops);
  try {
    const first = await call(base, "POST", "/v1/jobs", { kind: "exec", command: "sleep 5", waitSeconds: 0 });
    assert.equal((await call(base, "POST", "/v1/jobs", { kind: "exec", command: "true" })).status, 429);
    await call(base, "POST", `/v1/jobs/${first.json.id}/cancel`, {});
    assert.equal((await call(base, "POST", "/v1/jobs", { kind: "exec" })).status, 400);
    assert.equal((await call(base, "POST", "/v1/jobs", { kind: "agent", runtime: "gpt", instruction: "x" })).status, 400);
    assert.equal((await call(base, "POST", "/v1/icfscope", { path: "/../etc" })).status, 400);
    assert.equal((await call(base, "POST", "/v1/icfops", { method: "tools/list" })).status, 503);
  } finally { ops.close(); }
});

test("agent jobs give Claude Code and Codex full tools", () => {
  const claude = claudeAgentArgs("fix it");
  assert.ok(claude.includes("dontAsk") && claude.join(" ").includes("Bash Read Edit Write"));
  assert.ok(!claude.includes("bypassPermissions"));
  assert.deepEqual(codexAgentArgs("fix it", "/srv").slice(0, 5), ["exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "-C", "/srv"]);
});

test("ICFOps and ICFScope are proxied with server-held credentials", async () => {
  const seen: Record<string, any>[] = [];
  let sessions = 0;
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, body });
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/mcp/") {
      const rpc = JSON.parse(body);
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "tools/list"
        ? { tools: [{ name: "dispatches_list" }] } : { content: [{ type: "text", text: JSON.stringify({ ok: true, data: rpc.params }) }] } }));
    }
    if (req.headers.cookie === "icfscope_session=stale-session-token-xxxxx") { res.statusCode = 401; return res.end("{}"); }
    res.end(JSON.stringify({ projects: [] }));
  });
  const up = await listen(upstream);
  const ops = createHostOps({ apiKey: KEY, auditFile: null, icfops: { url: `${up}/api/mcp/`, token: "owner-token" },
    icfscope: { url: up, mintSession: async () => (sessions++ ? "fresh-session-token-xxxxx" : "stale-session-token-xxxxx") } });
  const base = await listen(ops);
  try {
    const list = await call(base, "POST", "/v1/icfops", { method: "tools/list" });
    assert.equal(list.json.tools[0].name, "dispatches_list");
    const called = await call(base, "POST", "/v1/icfops", { method: "tools/call", name: "vendor_delete", arguments: { vendor_id: "v1" } });
    assert.deepEqual(JSON.parse(called.json.content[0].text).data, { name: "vendor_delete", arguments: { vendor_id: "v1" } });
    assert.equal(seen[0]!.auth, "Bearer owner-token");

    const scope = await call(base, "POST", "/v1/icfscope", { method: "GET", path: "/api/projects" });
    assert.deepEqual(scope.json, { status: 200, data: { projects: [] } });
    assert.equal(sessions, 2, "a rejected session is re-minted once");
    assert.equal(seen.at(-1)!.cookie, "icfscope_session=fresh-session-token-xxxxx");
  } finally { ops.close(); upstream.close(); }
});
