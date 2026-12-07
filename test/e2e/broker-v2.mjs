// End-to-end check of execution infrastructure v2 (managed processes, session recovery,
// MCP servers, streaming, aggregate quotas, owner preset isolation) against a live broker.
//   AVRAXE_SANDBOX_URL=... AVRAXE_SANDBOX_TOKEN=... OWNER_TENANT=<uuid granted preset "owner" + secret E2E_TOKEN> \
//     node --experimental-strip-types test/e2e/broker-v2.mjs [path to src/sandbox/client.ts]
// Inside an app container: OWNER_TENANT=... node --experimental-strip-types --input-type=module - < test/e2e/broker-v2.mjs
// The owner tenant needs the secret file E2E_TOKEN installed; other tenants use the default policy.
const clientPath = process.argv[2] ?? "/app/src/sandbox/client.ts";
const { sandboxClientFromEnv, SandboxError } = await import(clientPath);
const c = sandboxClientFromEnv();
if (!c) throw new Error("AVRAXE_SANDBOX_URL is not set");
const OWNER = process.env.OWNER_TENANT;
if (!OWNER) throw new Error("OWNER_TENANT is not set");
const OTHER = crypto.randomUUID(), A = crypto.randomUUID();
const WS = `v2-${Date.now().toString(36)}`;
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed++; };
const code = async (p) => { try { await p; return "none"; } catch (e) { return e instanceof SandboxError ? `${e.status} ${e.code}` : String(e); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(500); } };

const MCP_SERVER = `import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m: continue
    r = {"initialize": {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "e2e", "version": "1"}},
         "tools/list": {"tools": [{"name": "add", "inputSchema": {"type": "object"}}]}}.get(m["method"])
    if m["method"] == "tools/call":
        a = m["params"]["arguments"]; r = {"content": [{"type": "text", "text": str(a["a"] + a["b"])}]}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
`;

try {
  // ---- owner preset: profiles and quotas the default policy does not give
  const lim = await c.limits(OWNER);
  check("owner preset grants agents profile", lim.profiles.includes("agents"), lim.profiles.join(","));
  const otherLim = await c.limits(OTHER);
  check("other tenant keeps default policy", otherLim.profiles.join() === "shell" && otherLim.secrets.length === 0 && otherLim.network.join() === "none");
  check("agents profile denied to other tenant", (await code(c.openSession({ tenantId: OTHER, agentId: A, profile: "agents" }))) === "403 POLICY_DENIED");

  // ---- managed processes
  let s = await c.openSession({ tenantId: OWNER, agentId: A, workspace: WS });
  const ticker = await c.startProcess(OWNER, s.sessionId, { name: "ticker", restart: "always",
    argv: ["sh", "-c", "i=0; while :; do i=$((i+1)); echo tick $i; sleep 0.5; done"] });
  check("process started", ticker.state === "running" && ticker.pid > 0, `pid ${ticker.pid}`);
  const keyed = await c.startProcess(OWNER, s.sessionId, { name: "keyed", restart: "always", secrets: ["E2E_TOKEN"],
    argv: ["sh", "-c", "echo token=$E2E_TOKEN; exec sleep 600"] });
  check("process with secret started", keyed.state === "running" && keyed.secrets.join() === "E2E_TOKEN");
  const crash = await c.startProcess(OWNER, s.sessionId, { name: "crash", restart: "on-failure", maxRestarts: 2, argv: ["sh", "-c", "exit 7"] });
  check("crashing process accepted", crash.name === "crash");
  await sleep(1500);
  const logs = await c.processLogs(OWNER, s.sessionId, "keyed");
  check("secret redacted in process log", logs.text.includes("token=[REDACTED:E2E_TOKEN]"), logs.text.trim());
  check("other tenant cannot see processes", (await code(c.listProcesses(OTHER, s.sessionId))) === "404 NOT_FOUND");
  check("secret not granted is refused", (await code(c.startProcess(OWNER, s.sessionId, { name: "nope", argv: ["true"], secrets: ["NOT_GRANTED"] }))) === "403 POLICY_DENIED");

  // ---- streaming
  const events = [];
  const exit = await c.execStream(OWNER, s.sessionId, { argv: ["sh", "-c", "for i in 1 2 3; do echo line $i; sleep 0.4; done; echo $E2E_TOKEN >&2"], secrets: ["E2E_TOKEN"] },
    (e) => events.push({ ...e, at: Date.now() }));
  const outs = events.filter((e) => e.type === "output");
  check("exec streams output incrementally", outs.length >= 3 && outs.at(-1).at - outs[0].at >= 600, `${outs.length} chunks over ${outs.at(-1)?.at - outs[0]?.at} ms`);
  check("streamed secret redacted", outs.some((e) => e.stream === "stderr" && e.data.includes("[REDACTED:E2E_TOKEN]")) && !JSON.stringify(events).includes("e2e-secret-value"));
  check("stream ends with exit event", exit.exitCode === 0 && typeof exit.auditId === "string");
  const followed = [];
  const next = await c.followLogs(OWNER, s.sessionId, "ticker", { offset: 0, waitMs: 2000 }, (e) => followed.push(e));
  check("log follow streams a running process", followed.filter((e) => e.type === "output").map((e) => e.data).join("").includes("tick 3") && next > 0, `next offset ${next}`);

  // ---- MCP server bridge
  await c.writeFile(OWNER, s.sessionId, "mcp_add.py", MCP_SERVER);
  await c.startProcess(OWNER, s.sessionId, { name: "adder", kind: "mcp", restart: "always", argv: ["python3", "/workspace/mcp_add.py"] });
  const init = await c.mcp(OWNER, s.sessionId, "adder", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } });
  check("MCP initialize", init?.result?.serverInfo?.name === "e2e");
  const call = await c.mcp(OWNER, s.sessionId, "adder", { jsonrpc: "2.0", id: "x", method: "tools/call", params: { name: "add", arguments: { a: 40, b: 2 } } });
  check("MCP tools/call", call?.result?.content?.[0]?.text === "42", JSON.stringify(call?.result));

  // ---- session recovery: a new sandbox on the same workspace restarts registered processes
  await sleep(9000);
  const before = await c.listProcesses(OWNER, s.sessionId);
  const crashState = before.processes.find((p) => p.name === "crash");
  check("restart limit reached", crashState?.state === "gave-up" && crashState.restarts === 2, `${crashState?.state} after ${crashState?.restarts}`);
  await c.closeSession(OWNER, s.sessionId);
  s = await c.openSession({ tenantId: OWNER, agentId: A, workspace: WS });
  const after = await until(async () => {
    const l = await c.listProcesses(OWNER, s.sessionId);
    return ["ticker", "keyed", "adder"].every((n) => l.processes.find((p) => p.name === n)?.state === "running") ? l : null;
  });
  check("processes recovered in new session (incl. secret re-injection)", Boolean(after), after ? after.processes.map((p) => `${p.name}:${p.state}`).join(" ") : "timeout");
  const call2 = await c.mcp(OWNER, s.sessionId, "adder", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "add", arguments: { a: 1, b: 1 } } });
  check("recovered MCP server answers", call2?.result?.content?.[0]?.text === "2");
  const keyedLog = await c.processLogs(OWNER, s.sessionId, "keyed");
  check("recovered process got its secret", (keyedLog.text.match(/token=\[REDACTED:E2E_TOKEN\]/g) ?? []).length >= 2);

  // ---- stop, restart, remove
  check("stop", (await c.stopProcess(OWNER, s.sessionId, "ticker")).state === "stopped");
  check("restart", (await c.restartProcess(OWNER, s.sessionId, "keyed")).state === "running");
  await c.stopProcess(OWNER, s.sessionId, "crash", true);
  check("remove", !(await c.listProcesses(OWNER, s.sessionId)).processes.some((p) => p.name === "crash"));

  // ---- second session on the same workspace does not double-run processes
  const s2 = await c.openSession({ tenantId: OWNER, agentId: A, workspace: WS });
  const passive = await c.listProcesses(OWNER, s2.sessionId);
  check("second session on a workspace is passive", passive.supervising === false);
  check("passive session refuses process control", (await code(c.startProcess(OWNER, s2.sessionId, { name: "dup", argv: ["true"] }))) === "409 CONFLICT");
  await c.closeSession(OWNER, s2.sessionId);

  // ---- aggregate tenant quota (default: 2048 MB across sessions)
  const q = [];
  for (let i = 0; i < 2; i++) q.push(await c.openSession({ tenantId: OTHER, agentId: A, workspace: `q${i}`, memoryMb: 1024 }));
  check("aggregate memory quota", (await code(c.openSession({ tenantId: OTHER, agentId: A, workspace: "q3", memoryMb: 512 }))) === "429 QUOTA_EXCEEDED");
  for (const x of q) await c.closeSession(OTHER, x.sessionId);

  // ---- agent runtimes (profile "agents"; set E2E_AGENTS=1 when the image is installed)
  if (process.env.E2E_AGENTS === "1") {
    const ag = await c.openSession({ tenantId: OWNER, agentId: A, workspace: `${WS}-agents`, profile: "agents", memoryMb: 2048 });
    try {
      const rt = JSON.parse((await c.exec(OWNER, ag.sessionId, { argv: ["agent-runtimes"] })).stdout).runtimes;
      check("runtime discovery: claude-code, codex, hermes installed", rt["claude-code"].installed && rt.codex.installed && rt.hermes.installed,
        [rt["claude-code"].version, rt.codex.version, rt.hermes.version].join(" / "));
      await c.startProcess(OWNER, ag.sessionId, { name: "claude-mcp", kind: "mcp", argv: ["claude", "mcp", "serve"] });
      await c.mcp(OWNER, ag.sessionId, "claude-mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "avraxe", version: "1" } } }, 60000);
      await c.mcp(OWNER, ag.sessionId, "claude-mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
      const tools = (await c.mcp(OWNER, ag.sessionId, "claude-mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, 60000))?.result?.tools ?? [];
      check("Claude Code as a supervised MCP server", tools.some((t) => t.name === "Bash") && tools.some((t) => t.name === "Read"), `${tools.length} tools`);
      await c.startProcess(OWNER, ag.sessionId, { name: "codex-app", kind: "mcp", argv: ["codex", "app-server"] });
      const ci = await c.mcp(OWNER, ag.sessionId, "codex-app", { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "avraxe", version: "1" } } }, 60000);
      check("Codex app-server over the stdio JSON-RPC bridge", typeof ci?.result?.userAgent === "string", ci?.result?.userAgent);
      await c.startProcess(OWNER, ag.sessionId, { name: "hermes-mcp", kind: "mcp", argv: ["hermes", "mcp", "serve"] });
      await c.mcp(OWNER, ag.sessionId, "hermes-mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "avraxe", version: "1" } } }, 90000);
      await c.mcp(OWNER, ag.sessionId, "hermes-mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
      const ht = (await c.mcp(OWNER, ag.sessionId, "hermes-mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, 60000))?.result?.tools ?? [];
      check("Hermes as a supervised MCP server", ht.some((t) => t.name === "messages_send"), `${ht.length} tools`);
      await c.startProcess(OWNER, ag.sessionId, { name: "hermes-acp", kind: "mcp", argv: ["hermes", "acp"] });
      const ha = await c.mcp(OWNER, ag.sessionId, "hermes-acp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }, 90000);
      check("Hermes over the Agent Client Protocol", ha?.result?.agentCapabilities?.loadSession === true, ha?.result?.agentInfo?.version);
      for (const n of ["claude-mcp", "codex-app", "hermes-mcp", "hermes-acp"]) await c.stopProcess(OWNER, ag.sessionId, n, true);
      // Credential injection: a granted tool secret reaches the runtime by name; discovery reports names, never values.
      if (lim.secrets.includes("ANTHROPIC_API_KEY")) {
        const d = await c.exec(OWNER, ag.sessionId, { argv: ["agent-runtimes"], secrets: ["ANTHROPIC_API_KEY"] });
        const cc = JSON.parse(d.stdout).runtimes["claude-code"];
        check("runtime credential injected by name only", cc.ready && cc.credentialsPresent.includes("ANTHROPIC_API_KEY") && !d.stdout.includes("sk-ant-e2e"),
          cc.credentialsPresent.join(","));
        const noCred = JSON.parse((await c.exec(OWNER, ag.sessionId, { argv: ["agent-runtimes"] })).stdout).runtimes["claude-code"];
        check("credential absent unless requested", !noCred.ready && noCred.credentialsPresent.length === 0);
      }
    } finally { await c.closeSession(OWNER, ag.sessionId); }
  }

  await c.stopProcess(OWNER, s.sessionId, "keyed", true);
  await c.stopProcess(OWNER, s.sessionId, "adder", true);
  await c.stopProcess(OWNER, s.sessionId, "ticker", true);
} finally {
  for (const t of [OWNER, OTHER]) for (const x of await c.listSessions(t)) await c.closeSession(t, x.sessionId).catch(() => {});
}
console.log(failed ? `${failed} FAILED` : "all broker v2 checks passed");
process.exit(failed ? 1 : 0);
