// Avraxe OS voice relay — the MCP server hosted by a private ChatGPT Site.
//
// ChatGPT (including GPT-Live voice on iOS) calls this Site's /mcp through the "Avraxe OS" plugin.
// Sites signs the caller in with ChatGPT before the request reaches this code. The relay forwards
// each MCP request to the Avraxe gateway with the gateway credential, which lives only in the Site's
// hosted secrets. Tools, authorization, idempotency, rate limits and audit all live in Avraxe.
//
// Hosted settings (Sites → More actions → Settings):
//   AVRAXE_MCP_URL          https://avraxe.srv1427612.hstgr.cloud/mcp
//   AVRAXE_GATEWAY_TOKEN    secret: the "ChatGPT voice gateway" bearer token
//   OWNER_EMAIL             optional: when Sites forwards a signed-in identity, only this account may call
//
// GET /health (behind the Site's sign-in) checks the whole chain — relay settings, gateway reachability,
// the credential, and the published tools — and reports it without revealing any secret.

const MAX_BODY = 64 * 1024;
const TIMEOUT_MS = 60_000;
// The gateway always answers with JSON; the MCP SDK refuses a POST whose Accept lacks either type.
const ACCEPT = "application/json, text/event-stream";
const MODERN = "2026-07-28";

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
}

/** The JSON-RPC id and method of a single request body, when it has them. */
function describe(text) {
  try {
    const msg = JSON.parse(text);
    if (msg && typeof msg === "object" && !Array.isArray(msg)) return { id: msg.id ?? null, method: typeof msg.method === "string" ? msg.method : null };
  } catch { /* not JSON: the gateway reports it */ }
  return { id: null, method: null };
}

/**
 * A failure the relay itself detected, shaped so ChatGPT can say what went wrong. A failed tool call
 * becomes a tool error the model reads aloud; any other request gets a JSON-RPC error with its id.
 */
function failure(request, code, message) {
  if (request.id === null) return json(502, { jsonrpc: "2.0", error: { code: -32005, message }, id: null });
  if (request.method === "tools/call") {
    return json(200, { jsonrpc: "2.0", id: request.id, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ code, error: message }) }] } });
  }
  return json(200, { jsonrpc: "2.0", id: request.id, error: { code: -32005, message } });
}

function configured(env) {
  if (!env.AVRAXE_MCP_URL || !env.AVRAXE_GATEWAY_TOKEN) return { ok: false, reason: "AVRAXE_MCP_URL and the AVRAXE_GATEWAY_TOKEN secret must be set in the Site's settings" };
  let target;
  try { target = new URL(env.AVRAXE_MCP_URL); } catch { return { ok: false, reason: "AVRAXE_MCP_URL is not a valid URL" }; }
  if (target.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(target.hostname)) return { ok: false, reason: "AVRAXE_MCP_URL must use HTTPS" };
  return { ok: true, target };
}

/** POST one MCP message to the gateway; a connection failure is retried once (every Avraxe write is idempotent). */
// MCP 2026-07-28 routing headers (Sites speaks this version to Site-hosted MCP servers).
const PASS_HEADERS = ["mcp-protocol-version", "mcp-method", "mcp-name"];

/** The MCP headers of the incoming request that the gateway needs to see. */
function mcpHeaders(request) {
  const out = {};
  for (const [name, value] of request.headers) {
    const n = name.toLowerCase();
    if (PASS_HEADERS.includes(n) || n.startsWith("mcp-param-")) out[n] = value;
  }
  return out;
}

async function upstream(target, env, body, extraHeaders, fetchImpl) {
  const headers = new Headers({ ...extraHeaders, authorization: `Bearer ${env.AVRAXE_GATEWAY_TOKEN}`, "content-type": "application/json", accept: ACCEPT });
  for (let attempt = 0; ; attempt++) {
    try {
      // Workers (the Sites runtime) reject redirect: "error" without a compatibility flag, so the relay
      // asks for "manual" and refuses any redirect itself: the credential never follows one.
      const res = await fetchImpl(target, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status >= 300 && res.status < 400) throw new Error(`gateway answered with a redirect (HTTP ${res.status})`);
      return res;
    } catch (error) {
      if (attempt >= 1 || error?.name === "TimeoutError") throw error;
    }
  }
}

async function health(env, fetchImpl) {
  const report = { relay: "ok", checkedAt: new Date().toISOString() };
  const config = configured(env);
  if (!config.ok) return json(503, { ...report, status: "not configured", problem: config.reason });
  report.gatewayHost = config.target.host;
  const started = Date.now();
  // Checked the way Sites itself calls the server: MCP 2026-07-28, server/discover first.
  const rpc = async (id, method, params) => {
    const message = { jsonrpc: "2.0", id, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "avraxe-relay-health", version: "1" } } } };
    const headers = { "mcp-protocol-version": MODERN, "mcp-method": method, ...(method === "tools/call" ? { "mcp-name": params.name } : {}) };
    const res = await upstream(config.target, env, JSON.stringify(message), headers, fetchImpl);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* reported below */ }
    return { status: res.status, body };
  };
  try {
    const init = await rpc(1, "server/discover", {});
    report.latencyMs = Date.now() - started;
    if (init.status === 401 || init.status === 403) return json(502, { ...report, status: "credential rejected", problem: "Avraxe refused AVRAXE_GATEWAY_TOKEN: set the current gateway token in the Site's secrets" });
    if (init.status !== 200 || !init.body?.result) return json(502, { ...report, status: "gateway error", problem: `server/discover returned HTTP ${init.status}` });
    report.server = init.body.result._meta?.["io.modelcontextprotocol/serverInfo"] ?? null;
    report.protocolVersions = init.body.result.supportedVersions ?? [];
    const tools = await rpc(2, "tools/list", {});
    report.tools = Array.isArray(tools.body?.result?.tools) ? tools.body.result.tools.map((t) => t.name) : [];
    const system = await rpc(3, "tools/call", { name: "system_health", arguments: {} });
    const sc = system.body?.result?.structuredContent;
    if (sc) report.avraxe = { status: sc.status, problems: sc.problems, agentsAvailable: sc.agentsAvailable, agents: (sc.agents ?? []).map((a) => ({ name: a.name, available: a.available, reason: a.reason ?? null })) };
    return json(200, { ...report, status: report.tools.length ? "ok" : "no tools" });
  } catch (error) {
    return json(502, { ...report, status: "gateway unreachable", problem: error?.name === "TimeoutError" ? "the gateway did not answer in time" : "could not connect to the gateway" });
  }
}

/** One secret-free line per MCP request in the Site's worker logs: method, outcome, upstream status or error. */
function trace(entry) {
  try { console.log(JSON.stringify({ relay: "avraxe-os", ...entry })); } catch { /* logging never breaks a request */ }
}

/** Error name, message and cause (fetch puts the network reason there), without anything secret. */
function reason(error) {
  const cause = error?.cause;
  return { name: error?.name ?? "Error", message: String(error?.message ?? error).slice(0, 200),
    ...(cause ? { cause: String(cause?.code ?? cause?.message ?? cause).slice(0, 200) } : {}) };
}

export async function relay(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const visitor = request.headers.get("oai-authenticated-user-email");
  if (env.OWNER_EMAIL && visitor && visitor.toLowerCase() !== env.OWNER_EMAIL.toLowerCase()) {
    return json(403, { jsonrpc: "2.0", error: { code: -32003, message: "Forbidden" }, id: null });
  }
  if (url.pathname === "/" && request.method === "GET") {
    return new Response("Avraxe OS voice relay. Private. Chain check: /health", { headers: { "content-type": "text/plain" } });
  }
  if (url.pathname === "/health" && request.method === "GET") return health(env, fetchImpl);
  if (url.pathname !== "/mcp") return json(404, { error: "Not found" });
  if (request.method !== "POST") return json(405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }, { allow: "POST" });

  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY) return json(413, { jsonrpc: "2.0", error: { code: -32004, message: "Request too large" }, id: null });
  const text = new TextDecoder().decode(body);
  const rpc = describe(text);
  const config = configured(env);
  const version = request.headers.get("mcp-protocol-version");
  if (!config.ok) {
    trace({ method: rpc.method, version, outcome: "not_configured", problem: config.reason });
    return failure(rpc, "RELAY_NOT_CONFIGURED", `The Avraxe OS relay is not configured: ${config.reason}.`);
  }

  let res;
  try {
    res = await upstream(config.target, env, body, mcpHeaders(request), fetchImpl);
  } catch (error) {
    trace({ method: rpc.method, version, outcome: "unreachable", gatewayHost: config.target.host, error: reason(error) });
    return failure(rpc, "AVRAXE_UNREACHABLE", error?.name === "TimeoutError"
      ? "Avraxe did not answer in time. Any task it accepted keeps running; ask for its status."
      : "Avraxe is unreachable from the relay right now. Nothing was sent.");
  }
  // A rejected gateway credential is the relay's problem, not the ChatGPT sign-in: never pass the
  // gateway's WWW-Authenticate on, or ChatGPT would ask the owner to reconnect a plugin that is fine.
  trace({ method: rpc.method, version, outcome: "forwarded", upstreamStatus: res.status });
  if (res.status === 401 || res.status === 403) {
    return failure(rpc, "RELAY_CREDENTIAL_REJECTED", "Avraxe rejected the relay's gateway credential. The owner must update AVRAXE_GATEWAY_TOKEN in the Site's settings.");
  }
  const type = res.headers.get("content-type") ?? "";
  if (res.status >= 500 || (res.status !== 202 && !type.includes("json") && !type.includes("event-stream"))) {
    return failure(rpc, "AVRAXE_ERROR", `Avraxe returned an error (HTTP ${res.status}). Try again shortly.`);
  }
  const out = new Headers({ "cache-control": "no-store" });
  for (const name of ["content-type", "mcp-session-id"]) { const v = res.headers.get(name); if (v) out.set(name, v); }
  return new Response(res.body, { status: res.status, headers: out });
}

export default { fetch: (request, env) => relay(request, env) };
