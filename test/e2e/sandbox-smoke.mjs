// End-to-end check of the execution infrastructure against a deployed stack.
// Runs inside the `app` container (it has the broker URL and token):
//   docker compose -p <project> exec -T app node --experimental-strip-types --input-type=module - < test/e2e/sandbox-smoke.mjs
// Exits non-zero on the first failed expectation. Uses the default policy only.
const { sandboxClientFromEnv, SandboxError } = await import("/app/src/sandbox/client.ts");
const c = sandboxClientFromEnv();
if (!c) throw new Error("AVRAXE_SANDBOX_URL is not set");
const T1 = crypto.randomUUID(), T2 = crypto.randomUUID(), A = crypto.randomUUID();
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed++; };
const code = async (p) => { try { await p; return "none"; } catch (e) { return e instanceof SandboxError ? `${e.status} ${e.code}` : String(e); } };

const h = await c.health();
check("broker healthy", h.ok === true, JSON.stringify(h.runtime));
const s = await c.openSession({ tenantId: T1, agentId: A, workspace: "smoke" });
const sh = async (cmd, o = {}) => c.exec(T1, s.sessionId, { argv: ["sh", "-c", cmd], ...o });
try {
  check("default network is none", s.network === "none");
  check("runs as uid 10002", (await sh("id -u")).stdout.trim() === "10002");
  check("no capabilities", /CapEff:\s+0+$/m.test((await sh("grep CapEff /proc/self/status")).stdout));
  check("no_new_privs", /NoNewPrivs:\s+1/.test((await sh("grep NoNewPrivs /proc/self/status")).stdout));
  check("read-only root filesystem", (await sh("touch /etc/x 2>/dev/null; echo $?")).stdout.trim() !== "0");
  check("only loopback interface", (await sh("awk 'NR>2{print $1}' /proc/net/dev | tr -d '\\n'")).stdout.trim() === "lo:");
  const t = await sh("sleep 30", { timeoutMs: 2000 });
  check("timeout enforced", t.timedOut && t.durationMs < 10000, `${t.durationMs} ms`);
  const o = await sh("yes | head -c 2000000", { maxOutputBytes: 1024 });
  check("output capped", o.stdout.length === 1024 && o.stdoutTruncated);
  await c.writeFile(T1, s.sessionId, "a/../note.txt", "persist me");
  check("file round trip", (await c.readFile(T1, s.sessionId, "note.txt")).toString() === "persist me");
  check("path traversal refused", (await code(c.readFile(T1, s.sessionId, "../../etc/passwd"))).startsWith("400"));
  check("other tenant gets 404", (await code(c.exec(T2, s.sessionId, { argv: ["id"] }))) === "404 NOT_FOUND");
  check("egress denied by default policy", (await code(c.openSession({ tenantId: T1, agentId: A, network: "egress" }))) === "403 POLICY_DENIED");
  check("secrets denied by default policy", (await code(c.exec(T1, s.sessionId, { argv: ["true"], secrets: ["ANY_TOKEN"] }))) === "403 POLICY_DENIED");
  await c.closeSession(T1, s.sessionId);
  const s2 = await c.openSession({ tenantId: T1, agentId: A, workspace: "smoke" });
  check("workspace persists across sessions", (await c.readFile(T1, s2.sessionId, "note.txt")).toString() === "persist me");
  await c.closeSession(T1, s2.sessionId);
} finally {
  for (const x of await c.listSessions(T1)) await c.closeSession(T1, x.sessionId).catch(() => {});
}
if (failed) { console.log(`${failed} check(s) failed`); process.exit(1); }
console.log("sandbox smoke passed");
