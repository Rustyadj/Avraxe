// Avraxe OS voice relay — the MCP server hosted by a private ChatGPT Site.
//
// ChatGPT (including GPT-Live voice on iOS) calls this Site's /mcp through the "Avraxe OS" plugin.
// The relay forwards each MCP request unchanged to the Avraxe gateway and adds the gateway
// credential, which lives only in the Site's hosted secrets. It holds no logic and no state:
// tools, authorization, idempotency, rate limits and audit all live in Avraxe.
//
// Hosted settings (Sites → More actions → Settings):
//   AVRAXE_MCP_URL          https://avraxe.srv1427612.hstgr.cloud/mcp
//   AVRAXE_GATEWAY_TOKEN    secret: the "ChatGPT voice gateway" bearer token
//   OWNER_EMAIL             optional: when Sites forwards a signed-in identity, only this account may call

const MAX_BODY = 64 * 1024;
const FORWARD = ["content-type", "accept", "mcp-protocol-version", "last-event-id"];

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export async function relay(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  if (url.pathname === "/" && request.method === "GET") {
    return new Response("Avraxe OS voice relay. Private.", { headers: { "content-type": "text/plain" } });
  }
  if (url.pathname !== "/mcp") return json(404, { error: "Not found" });
  if (request.method !== "POST") return json(405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  if (!env.AVRAXE_MCP_URL || !env.AVRAXE_GATEWAY_TOKEN) return json(503, { jsonrpc: "2.0", error: { code: -32002, message: "Relay is not configured" }, id: null });
  const target = new URL(env.AVRAXE_MCP_URL);
  if (target.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(target.hostname)) return json(503, { error: "Gateway must be HTTPS" });
  const visitor = request.headers.get("oai-authenticated-user-email");
  if (env.OWNER_EMAIL && visitor && visitor.toLowerCase() !== env.OWNER_EMAIL.toLowerCase()) {
    return json(403, { jsonrpc: "2.0", error: { code: -32003, message: "Forbidden" }, id: null });
  }
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY) return json(413, { jsonrpc: "2.0", error: { code: -32004, message: "Request too large" }, id: null });
  const headers = new Headers({ authorization: `Bearer ${env.AVRAXE_GATEWAY_TOKEN}` });
  for (const name of FORWARD) { const v = request.headers.get(name); if (v) headers.set(name, v); }
  let upstream;
  try {
    upstream = await fetchImpl(target, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(60_000) });
  } catch {
    return json(502, { jsonrpc: "2.0", error: { code: -32005, message: "Avraxe is unreachable" }, id: null });
  }
  const out = new Headers();
  for (const name of ["content-type", "mcp-session-id", "www-authenticate"]) { const v = upstream.headers.get(name); if (v) out.set(name, v); }
  out.set("cache-control", "no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export default { fetch: (request, env) => relay(request, env) };
