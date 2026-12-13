import assert from "node:assert/strict";
import { test } from "node:test";
import { relay } from "../src/index.js";

const env = { AVRAXE_MCP_URL: "https://avraxe.example/mcp", AVRAXE_GATEWAY_TOKEN: "avx_secret", OWNER_EMAIL: "owner@example.com" };
const post = (headers = {}, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') =>
  new Request("https://site.example/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

test("forwards MCP POSTs with the server-side credential, drops caller auth", async () => {
  let seen;
  const res = await relay(post({ authorization: "Bearer attacker", "oai-authenticated-user-email": "OWNER@example.com" }), env, async (url, init) => {
    seen = { url: String(url), auth: init.headers.get("authorization"), body: new TextDecoder().decode(init.body) };
    return new Response('{"ok":1}', { status: 200, headers: { "content-type": "application/json", "set-cookie": "x=1" } });
  });
  assert.equal(res.status, 200);
  assert.equal(seen.url, env.AVRAXE_MCP_URL);
  assert.equal(seen.auth, "Bearer avx_secret");
  assert.match(seen.body, /tools\/list/);
  assert.equal(res.headers.get("set-cookie"), null);
});

test("refuses other paths, methods, identities, oversized bodies and missing config", async () => {
  const never = async () => { throw new Error("must not forward"); };
  assert.equal((await relay(new Request("https://site.example/api/x", { method: "POST", body: "{}" }), env, never)).status, 404);
  assert.equal((await relay(new Request("https://site.example/mcp"), env, never)).status, 405);
  assert.equal((await relay(post({ "oai-authenticated-user-email": "someone@else.com" }), env, never)).status, 403);
  assert.equal((await relay(post({}, "x".repeat(70_000)), env, never)).status, 413);
  assert.equal((await relay(post(), {}, never)).status, 503);
  assert.equal((await relay(post(), { ...env, AVRAXE_MCP_URL: "http://evil.example/mcp" }, never)).status, 503);
  const down = await relay(post(), env, async () => { throw new Error("ECONNREFUSED"); });
  assert.equal(down.status, 502);
  assert.ok(!(await down.text()).includes("avx_secret"));
});
