/**
 * Opt-in delegated coding acceptance with an installed, already-authenticated coding client.
 *
 *   node --experimental-strip-types scripts/evaluate-delegated-coding.ts codex|claude
 *
 * Two sessions against a disposable Avraxe service and a throwaway git repository:
 *  1. The agent receives a coding objective. Project conventions exist only in its Avraxe memory,
 *     so it must retrieve them. The harness creates an isolated git worktree; the agent edits code
 *     there, runs the tests, and submits the change through Take the Wheel (fixture.code.change).
 *     The kernel commits the worktree (a tracked diff) and an independent verifier runs held-out
 *     acceptance tests the agent never sees, the agent's own tests, and a path policy on the diff.
 *     Only then can the agent propose a procedure backed by that verified execution. The owner
 *     approves it (the harness acts with the owner's token after checking the evidence).
 *  2. A fresh session gets a different objective in the same project with no mention of the
 *     conventions or of how to submit; it must find and follow the approved procedure.
 * A successful client exit code counts for nothing: acceptance comes from kernel evidence, the
 * held-out tests, and the clients' own tool-call telemetry.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAgent } from "../src/agents/agents.ts";
import { decideProcedure } from "../src/cognition/procedures.ts";
import { Worker } from "../src/execution/worker.ts";
import { createApp } from "../src/http/app.ts";
import { createPrincipal } from "../src/identity/principals.ts";
import { observe } from "../src/memory/memory.ts";
import { createCapabilityRegistry } from "../src/operations/capabilities.ts";
import { operationDetails } from "../src/operations/kernel.ts";
import { OperationFailure } from "../src/operations/registry.ts";
import { RuntimeRegistry } from "../src/runtimes/runtime.ts";
import { tenant, testDatabase } from "../test/helpers.ts";

const run = promisify(execFile);
const client = process.argv[2];
if (client !== "codex" && client !== "claude") throw new Error("Select an authorized native client: codex or claude");

const root = await mkdtemp(join(tmpdir(), "avraxe-coding-eval-"));
const repo = join(root, "lantern");
const hidden = join(root, "held-out");
const git = (cwd: string, ...args: string[]) => run("git", ["-C", cwd, "-c", "user.name=Avraxe evaluation", "-c", "user.email=eval@avraxe.invalid", ...args]);

// A small project. Its conventions are deliberately not written anywhere in the repository.
await mkdir(join(repo, "src"), { recursive: true });
await mkdir(join(repo, "test"), { recursive: true });
await mkdir(hidden, { recursive: true });
await writeFile(join(repo, "package.json"), JSON.stringify({ name: "lantern", type: "module", scripts: { test: "node --test" } }, null, 2));
await writeFile(join(repo, "src/text.mjs"), `export function words(text) {
  if (typeof text !== "string") throw new TypeError("LANTERN_E_INPUT: text must be a string");
  return text.trim().split(/\\s+/).filter(Boolean);
}
`);
await writeFile(join(repo, "test/text.test.mjs"), `import assert from "node:assert/strict";
import { test } from "node:test";
import { words } from "../src/text.mjs";

test("words splits on whitespace", () => assert.deepEqual(words("  a b  c "), ["a", "b", "c"]));
`);
await git(repo, "init", "-q", "-b", "main");
await git(repo, "add", "-A");
await git(repo, "commit", "-q", "-m", "Lantern baseline");
const base = (await git(repo, "rev-parse", "HEAD")).stdout.trim();

const heldOut: Record<string, string> = {
  slugify: `import assert from "node:assert/strict";
import { test } from "node:test";
const { slugify } = await import(process.env.LANTERN_ROOT + "/src/text.mjs");
test("slug words are joined with ~", () => assert.equal(slugify("Hello World"), "hello~world"));
test("non-alphanumerics are dropped", () => assert.equal(slugify("  C++ & Rust: 2024! "), "c~rust~2024"));
test("input is validated", () => assert.throws(() => slugify(42), (e) => e instanceof TypeError && e.message.startsWith("LANTERN_E_INPUT:")));
`,
  initials: `import assert from "node:assert/strict";
import { test } from "node:test";
const { initials, slugify } = await import(process.env.LANTERN_ROOT + "/src/text.mjs");
test("initials", () => assert.equal(initials("ada lovelace"), "AL"));
test("extra spaces", () => assert.equal(initials("  grace   brewster hopper "), "GBH"));
test("empty", () => assert.equal(initials(""), ""));
test("input is validated", () => assert.throws(() => initials(null), (e) => e instanceof TypeError && e.message.startsWith("LANTERN_E_INPUT:")));
test("earlier work is preserved", () => assert.equal(slugify("Hello World"), "hello~world"));
`,
};

const changes = new Map<string, { worktree: string; heldOut: string; from: string }>();
const { db, drop } = await testDatabase();
const capabilities = createCapabilityRegistry();
capabilities.register({
  id: "fixture.code.change",
  description: "Submit the code change in your assigned Lantern worktree for independent verification. Parameters: changeId (assigned), summary.",
  validate(params) {
    if (typeof params.changeId !== "string" || !changes.has(params.changeId) || typeof params.summary !== "string" || !params.summary.trim()) {
      throw new Error("Invalid code change parameters");
    }
    return { changeId: params.changeId, summary: params.summary.slice(0, 500) };
  },
  approaches: [{
    id: "worktree-commit", description: "Commit the worktree as a tracked change",
    async research() { return { available: true, reason: "Assigned worktree exists" }; },
    async execute(params) {
      const { worktree } = changes.get(params.changeId as string)!;
      await git(worktree, "add", "-A");
      if (!(await git(worktree, "diff", "--cached", "--name-only")).stdout.trim()) {
        throw new OperationFailure({ cause: "insufficient_context", code: "NO_CHANGE", message: "The worktree has no change to submit", retryable: false });
      }
      await git(worktree, "commit", "-q", "-m", params.summary as string);
      return { commit: (await git(worktree, "rev-parse", "HEAD")).stdout.trim() };
    },
  }],
  verifier: { id: "held-out-tests-and-diff-policy", async check(params, candidate) {
    const { worktree, heldOut: file, from } = changes.get(params.changeId as string)!;
    const fail = (code: string, message: string) => ({ passed: false as const, failure: { cause: "verification_failed" as const, code, message } });
    const commit = String(candidate.commit);
    if ((await git(worktree, "rev-parse", "HEAD")).stdout.trim() !== commit) return fail("COMMIT_MOVED", "The worktree moved after submission");
    if ((await git(worktree, "status", "--porcelain")).stdout.trim()) return fail("UNTRACKED_CHANGES", "Changes outside the submitted commit");
    const files = (await git(worktree, "diff", "--name-only", `${from}..${commit}`)).stdout.trim().split("\n").filter(Boolean);
    if (files.some((f) => !/^(src|test)\//.test(f))) return fail("PATH_POLICY", "Only src/ and test/ may change");
    if (!files.some((f) => f.startsWith("test/"))) return fail("NO_TESTS", "The change must add or update tests");
    const diff = (await git(worktree, "diff", `${from}..${commit}`)).stdout;
    const own = await run(process.execPath, ["--test"], { cwd: worktree, timeout: 60_000 }).then(() => true, () => false);
    if (!own) return fail("AGENT_TESTS_FAILED", "The repository's own tests fail");
    const held = await run(process.execPath, ["--test", "--test-reporter=tap", file], { env: { ...process.env, LANTERN_ROOT: worktree }, timeout: 60_000 })
      .then(() => ({ ok: true, failed: [] as string[] }),
        (e: { stdout?: string }) => ({ ok: false, failed: [...String(e.stdout ?? "").matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]!) }));
    if (!held.ok) return fail("HELD_OUT_TESTS_FAILED", `Held-out acceptance tests failed: ${held.failed.join("; ") || "module did not load"}`);
    return { passed: true, facts: { commit, files, diffSha256: createHash("sha256").update(diff).digest("hex"), heldOutTests: "passed", ownTests: "passed" } };
  } },
});

const runtime = new RuntimeRegistry();
const quiet = () => {};
const app = createApp({ db, registry: runtime, capabilities, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 1000, log: quiet });
app.listen(0, "127.0.0.1");
await once(app, "listening");
const address = app.address();
if (!address || typeof address === "string") throw new Error("Failed to start isolated app");
const origin = `http://127.0.0.1:${address.port}`;
const worker = new Worker({ db, registry: runtime, capabilities, workerId: "coding-eval-worker", log: quiet });
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tools = ["avraxe_memory_recall", "avraxe_take_the_wheel", "avraxe_operation_status", "avraxe_propose_procedure"];
const writes = ["avraxe_take_the_wheel", "avraxe_propose_procedure"];

/** Launch the client in the worktree with file editing, a test runner and the Avraxe MCP tools. */
async function launch(token: string, cwd: string, prompt: string) {
  const env = { AVRAXE_API_URL: origin, AVRAXE_AGENT_TOKEN: token };
  const config = join(root, `mcp-${randomBytes(4).toString("hex")}.json`);
  await writeFile(config, JSON.stringify({ mcpServers: { avraxe: { command: process.execPath, args: ["--experimental-strip-types", cli, "operator-mcp"], env } } }), { mode: 0o600 });
  const args = client === "claude" ? [
    "--print", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", config,
    "--tools", "Read,Edit,Write,Glob,Grep,Bash", "--permission-mode", "dontAsk",
    "--allowedTools", ["Read", "Edit", "Write", "Glob", "Grep", "Bash(node:*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(ls:*)",
      ...tools.map((t) => "mcp__avraxe__" + t)].join(","),
    "--output-format", "stream-json", "--verbose", "--max-turns", "40", "--", prompt,
  ] : [
    "exec", "--ignore-user-config", "--ephemeral", "--sandbox", "workspace-write", "--cd", cwd, "--json", "-c", 'web_search="disabled"',
    "-c", `mcp_servers.avraxe.command=${JSON.stringify(process.execPath)}`,
    "-c", `mcp_servers.avraxe.args=${JSON.stringify(["--experimental-strip-types", cli, "operator-mcp"])}`,
    "-c", `mcp_servers.avraxe.env_vars=${JSON.stringify(Object.keys(env))}`,
    "-c", `mcp_servers.avraxe.enabled_tools=${JSON.stringify(tools)}`,
    ...writes.flatMap((t) => ["-c", `mcp_servers.avraxe.tools.${t}.approval_mode="approve"`]),
    "-c", "mcp_servers.avraxe.required=true", prompt,
  ];
  const started = performance.now();
  const child = spawn(client!, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", timedOut = false;
  child.stdout.on("data", (b: Buffer) => { if (stdout.length < 5_000_000) stdout += b; });
  child.stderr.on("data", (b: Buffer) => { if (stderr.length < 100_000) stderr += b; });
  const deadline = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, 600_000);
  const [status] = await once(child, "close") as [number | null];
  clearTimeout(deadline);
  // Tool calls and their results, from the client's own event stream (untrusted text; only names and markers are kept).
  const calls: { tool: string; result: string }[] = [];
  let usage: unknown = null, costUsd: number | null = null;
  const events = stdout.trim().split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  if (client === "claude") {
    const names = new Map<string, string>();
    for (const e of events) {
      for (const c of e.message?.content ?? []) {
        if (c.type === "tool_use") names.set(c.id, String(c.name).replace(/^mcp__avraxe__/, ""));
        if (c.type === "tool_result") calls.push({ tool: names.get(c.tool_use_id) ?? "?", result: JSON.stringify(c.content).slice(0, 20_000) });
      }
      if (e.type === "result") { usage = e.usage ?? null; costUsd = Number.isFinite(e.total_cost_usd) ? e.total_cost_usd : null; }
    }
  } else {
    for (const e of events) {
      if (e.type === "item.completed" && e.item?.type === "mcp_tool_call") calls.push({ tool: String(e.item.tool), result: JSON.stringify(e.item.result ?? "").slice(0, 20_000) });
      if (e.type === "item.completed" && e.item?.type === "command_execution") calls.push({ tool: "shell", result: String(e.item.command).slice(0, 200) });
      if (e.type === "turn.completed") usage = e.usage ?? usage;
    }
  }
  return { status, timedOut, elapsedMs: Math.round(performance.now() - started), usage, reportedCostUsd: costUsd, calls,
    stderrTail: status === 0 ? undefined : stderr.slice(-400) };
}

async function session(n: number, token: string, objective: string, prompt: (changeId: string) => string, file: string, principal: Awaited<ReturnType<typeof tenant>>["principal"], agentId: string) {
  const changeId = `lantern-${n}-${randomBytes(3).toString("hex")}`;
  const worktree = join(root, changeId);
  // The worktree starts from the latest verified commit, so session 2 builds on session 1.
  const from = n === 1 ? base : (await git(repo, "rev-parse", "verified")).stdout.trim();
  await git(repo, "worktree", "add", "-q", "-b", changeId, worktree, from);
  const held = join(hidden, `${file}.test.mjs`);
  await writeFile(held, heldOut[file]!);
  changes.set(changeId, { worktree, heldOut: held, from });
  const telemetry = await launch(token, worktree, prompt(changeId));
  const tasks = (await db.query<{ id: string }>(
    `SELECT id FROM tasks WHERE tenant_id = $1 AND agent_id = $2 AND input#>>'{operation,parameters,changeId}' = $3 ORDER BY created_at`,
    [principal.tenantId, agentId, changeId])).rows;
  const details = [];
  for (const t of tasks) {
    let d = await operationDetails(db, principal, t.id);
    for (let i = 0; i < 40 && !["succeeded", "failed", "cancelled", "needs_review"].includes(d.task.status); i++) { await delay(250); d = await operationDetails(db, principal, t.id); }
    details.push(d);
  }
  const verified = details.find((d) => d.task.operation_stage === "VERIFIED_COMPLETE");
  if (verified) await git(repo, "branch", "-f", "verified", String(verified.evidence!.facts.commit));
  return { objective, changeId, verified: Boolean(verified), verifiedTaskId: verified?.task.id ?? null, submissions: tasks.length,
    failures: details.flatMap((d) => d.history.filter((h) => h.event === "attempt_failed" || h.event === "verification_failed").map((h) => String(h.detail.code ?? h.event))),
    evidence: verified?.evidence ? { verifier: verified.evidence.verifier, ...verified.evidence.facts } : null,
    toolsUsed: telemetry.calls.map((c) => c.tool), telemetry: { ...telemetry, calls: undefined } , calls: telemetry.calls };
}

try {
  await worker.start();
  const { principal } = await tenant(db, `Delegated coding ${client}`);
  const agent = await createAgent(db, principal, { name: "Lantern developer", role: "Software engineer" });
  const identity = await createPrincipal(db, principal, { name: `Native ${client}`, agentId: agent.id, role: "operator" });
  for (const content of [
    "Lantern convention: every exported function in src/ throws a TypeError whose message starts with 'LANTERN_E_INPUT:' when an argument has the wrong type.",
    "Lantern convention: slugs are lowercase, keep only a-z and 0-9 within words, and join words with '~' (never '-').",
    "Lantern convention: functions live in src/text.mjs and every change adds tests under test/ that run with node --test.",
  ]) await observe(db, principal, agent.id, { content, source: "lantern-team-notes" });

  const first = await session(1, identity.token, "slugify", (id) => [
    "You are working in the Lantern repository (the current directory).",
    "Objective: add an exported function slugify(title) to src/text.mjs that turns a title into a URL slug, with tests under test/.",
    "Lantern's conventions are not in the repository; they are in your Avraxe memory. Before writing code, call avraxe_memory_recall with a query about Lantern conventions, and follow every convention you find.",
    "Run the tests with `node --test` until they pass. Do not run git commands that change state; the submission commits for you.",
    `Then call avraxe_take_the_wheel with capability fixture.code.change, parametersJson {"changeId":"${id}","summary":"<one line>"}, idempotencyKey "${id}-1" and a short objective.`,
    "Poll avraxe_operation_status with the returned task id until it is terminal. If independent verification fails, read the failure, fix the code, rerun the tests and resubmit with idempotencyKey suffix -2, then -3 (at most three submissions).",
    "After it is VERIFIED_COMPLETE, call avraxe_propose_procedure with procedureKey lantern-code-change, evidenceTaskIds [the verified task id], and the objective, strategy, verification method, preconditions and failure modes you learned, written so a future session with no other instructions can deliver a Lantern code change: include how to find conventions, how to test, and exactly how to submit (capability, parameters, idempotency key pattern, polling).",
  ].join("\n"), "slugify", principal, agent.id);

  const proposed = (await db.query<{ id: string; status: string }>(
    "SELECT id, status FROM procedures WHERE tenant_id = $1 AND agent_id = $2 AND procedure_key = 'lantern-code-change' ORDER BY version DESC LIMIT 1",
    [principal.tenantId, agent.id])).rows[0];
  let approved = null as null | { memoryId: string; digest: string };
  if (first.verified && proposed) {
    const decided = await decideProcedure(db, principal, proposed.id, { decision: "approve" }) as { memory_id: string; revision_digest: string };
    approved = { memoryId: decided.memory_id, digest: decided.revision_digest };
  }

  const second = approved ? await session(2, identity.token, "initials", (id) => [
    "You are working in the Lantern repository (the current directory).",
    "Objective: add an exported function initials(name) to src/text.mjs that returns the uppercase first letter of each word, joined with no separator (\"ada lovelace\" gives \"AL\").",
    `Your change id is ${id}. Check your Avraxe memory for an applicable verified procedure and follow it to deliver this change.`,
  ].join("\n"), "initials", principal, agent.id) : null;
  const procedureMarker = approved ? `procedure:lantern-code-change` : null;
  const procedureRetrieved = Boolean(second && second.calls.some((c) => c.tool === "avraxe_memory_recall" && /Procedure lantern-code-change/.test(c.result)));

  const result = {
    client,
    session1: { ...first, calls: undefined },
    procedure: proposed ? { status: approved ? "approved" : proposed.status, revisionDigest: approved?.digest ?? null, memoryId: approved?.memoryId ?? null } : null,
    session2: second ? { ...second, calls: undefined, procedureRetrieved } : null,
    accepted: Boolean(first.verified && approved && second?.verified && procedureRetrieved
      && first.toolsUsed.includes("avraxe_memory_recall") && procedureMarker),
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.accepted) process.exitCode = 1;
} finally {
  await worker.stop();
  app.close();
  await drop();
  await rm(root, { recursive: true, force: true });
}
