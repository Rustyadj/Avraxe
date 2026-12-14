import assert from "node:assert/strict";
import { test } from "node:test";
import { relay } from "../src/index.js";

const env = { AVRAXE_MCP_URL: "https://avraxe.example/mcp", AVRAXE_GATEWAY_TOKEN: "avx_secret", OWNER_EMAIL: "owner@example.com" };
const LIST = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
const CALL = '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"list_agents","arguments":{}}}';
const post = (headers = {}, body = LIST) =>
  new Request("https://site.example/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const never = async () => { throw new Error("must not forward"); };

test("forwards MCP POSTs with the server-side credential and a complete Accept, drops caller auth", async () => {
  let seen;
  const res = await relay(post({ authorization: "Bearer attacker", accept: "application/json", "oai-authenticated-user-email": "OWNER@example.com", "mcp-protocol-version": "2025-06-18" }), env, async (url, init) => {
    seen = { url: String(url), auth: init.headers.get("authorization"), accept: init.headers.get("accept"), type: init.headers.get("content-type"),
      version: init.headers.get("mcp-protocol-version"), body: new TextDecoder().decode(init.body) };
    return new Response('{"ok":1}', { status: 200, headers: { "content-type": "application/json", "set-cookie": "x=1" } });
  });
  assert.equal(res.status, 200);
  assert.equal(seen.url, env.AVRAXE_MCP_URL);
  assert.equal(seen.auth, "Bearer avx_secret");
  assert.equal(seen.accept, "application/json, text/event-stream");
  assert.equal(seen.type, "application/json");
  assert.equal(seen.version, "2025-06-18");
  assert.match(seen.body, /tools\/list/);
  assert.equal(res.headers.get("set-cookie"), null);
});

test("refuses other paths, methods, identities and oversized bodies", async () => {
  assert.equal((await relay(new Request("https://site.example/api/x", { method: "POST", body: "{}" }), env, never)).status, 404);
  const get = await relay(new Request("https://site.example/mcp"), env, never);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.equal((await relay(post({ "oai-authenticated-user-email": "someone@else.com" }), env, never)).status, 403);
  assert.equal((await relay(post({}, "x".repeat(70_000)), env, never)).status, 413);
});

test("relay failures reach ChatGPT as speakable errors with the request id, never as a plugin sign-in challenge", async () => {
  const toolError = async (res) => {
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.id, 7);
    assert.equal(body.result.isError, true);
    return JSON.parse(body.result.content[0].text);
  };
  assert.equal((await toolError(await relay(post({}, CALL), {}, never))).code, "RELAY_NOT_CONFIGURED");
  assert.equal((await toolError(await relay(post({}, CALL), { ...env, AVRAXE_MCP_URL: "http://evil.example/mcp" }, never))).code, "RELAY_NOT_CONFIGURED");

  const rejected = await relay(post({}, CALL), env, async () =>
    new Response('{"error":"Unauthorized"}', { status: 401, headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="avraxe"' } }));
  assert.equal(rejected.headers.get("www-authenticate"), null);
  assert.equal((await toolError(rejected)).code, "RELAY_CREDENTIAL_REJECTED");

  const listFail = await relay(post(), env, async () => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
  const listBody = await listFail.json();
  assert.equal(listBody.id, 1);
  assert.match(listBody.error.message, /HTTP 502/);

  let attempts = 0;
  const down = await relay(post({}, CALL), env, async () => { attempts++; throw new TypeError("ECONNREFUSED"); });
  assert.equal(attempts, 2, "a connection failure is retried once");
  const err = await toolError(down);
  assert.equal(err.code, "AVRAXE_UNREACHABLE");
  assert.ok(!JSON.stringify(err).includes("avx_secret"));
});

test("recovers from one dropped connection", async () => {
  let attempts = 0;
  const res = await relay(post(), env, async () => {
    if (attempts++ === 0) throw new TypeError("socket hang up");
    return new Response('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}', { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, 1);
});

test("/health reports the chain without secrets", async () => {
  const notSet = await relay(new Request("https://site.example/health"), {}, never);
  assert.equal(notSet.status, 503);
  assert.equal((await notSet.json()).status, "not configured");

  const gateway = async (_url, init) => {
    const msg = JSON.parse(init.body);
    const result = msg.method === "initialize" ? { serverInfo: { name: "avraxe-os", version: "1.1.0" } }
      : msg.method === "tools/list" ? { tools: [{ name: "list_agents" }, { name: "system_health" }] }
        : { structuredContent: { status: "healthy", problems: [], agentsAvailable: 1, agents: [{ name: "Claude Code", available: true }] } };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const ok = await relay(new Request("https://site.example/health"), env, gateway);
  const report = await ok.json();
  assert.equal(ok.status, 200);
  assert.equal(report.status, "ok");
  assert.deepEqual(report.tools, ["list_agents", "system_health"]);
  assert.equal(report.avraxe.agents[0].name, "Claude Code");
  assert.ok(!JSON.stringify(report).includes("avx_secret"));

  const bad = await relay(new Request("https://site.example/health"), env, async () => new Response("{}", { status: 401, headers: { "content-type": "application/json" } }));
  assert.equal((await bad.json()).status, "credential rejected");
});

test("forwards MCP 2026-07-28 routing headers so the gateway can validate them", async () => {
  let seen;
  await relay(post({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "list_agents", "mcp-param-region": "x", "x-other": "no" }, CALL), env, async (url, init) => {
    seen = Object.fromEntries(init.headers);
    return new Response('{"jsonrpc":"2.0","id":7,"result":{"resultType":"complete","content":[]}}', { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.equal(seen["mcp-protocol-version"], "2026-07-28");
  assert.equal(seen["mcp-method"], "tools/call");
  assert.equal(seen["mcp-name"], "list_agents");
  assert.equal(seen["mcp-param-region"], "x");
  assert.equal(seen["x-other"], undefined);
  assert.equal(seen.authorization, "Bearer avx_secret");
});

test("never asks fetch for redirect: \"error\" (unsupported by the Sites Workers runtime) and never follows a redirect", async () => {
  let mode;
  const res = await relay(post({}, CALL), env, async (url, init) => {
    mode = init.redirect;
    return new Response(null, { status: 302, headers: { location: "https://elsewhere.example/mcp" } });
  });
  assert.equal(mode, "manual");
  const body = await res.json();
  assert.equal(body.id, 7);
  assert.equal(JSON.parse(body.result.content[0].text).code, "AVRAXE_UNREACHABLE");
});
