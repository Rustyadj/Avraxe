import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgent } from "../src/agents/agents.ts";
import { MAX_COMPUTER_STEPS, requestedCommand } from "../src/execution/agent-computer.ts";
import { enqueueChat } from "../src/execution/tasks.ts";
import { Worker } from "../src/execution/worker.ts";
import { authenticate, createPrincipal } from "../src/identity/principals.ts";
import { RuntimeError, RuntimeRegistry, type Runtime, type RuntimeRequest } from "../src/runtimes/runtime.ts";
import { provisionWorkstation } from "../src/workstations/workstations.ts";
import { tenant, testDatabase } from "./helpers.ts";

type Json = any;

/** The broker's contract in memory: one filesystem per workspace, sessions scoped to it. */
function fakeComputers() {
  const disks = new Map<string, Map<string, string>>();
  const sessions = new Map<string, string>();
  const commands: { workspace: string; command: string }[] = [];
  let n = 0;
  const provider = {
    id: "container",
    async open(scope: Json) {
      const id = `s${++n}`;
      sessions.set(id, scope.workspace);
      if (!disks.has(scope.workspace)) disks.set(scope.workspace, new Map());
      return { sessionId: id, tenantId: scope.tenantId, agentId: scope.agentId, workspace: scope.workspace, profile: scope.profile,
        network: "none", purpose: "terminal", expiresAt: new Date(Date.now() + 60_000).toISOString() } as any;
    },
    async close(_t: string, id: string) { sessions.delete(id); },
    async probe() {},
    async run(_scope: Json, id: string, command: string, output: (e: Json) => void) {
      const workspace = sessions.get(id)!;
      commands.push({ workspace, command });
      const disk = disks.get(workspace)!;
      let m;
      if ((m = /^echo (\S+) > (\S+)$/.exec(command))) { disk.set(m[2]!, m[1]!); return { exitCode: 0 }; }
      if ((m = /^cat (\S+)$/.exec(command))) {
        if (!disk.has(m[1]!)) { output({ type: "output", stream: "stderr", data: `cat: ${m[1]}: No such file or directory\n` }); return { exitCode: 1 }; }
        output({ type: "output", stream: "stdout", data: disk.get(m[1]!)! + "\n" });
        return { exitCode: 0 };
      }
      if ((m = /^echo (.*)$/.exec(command))) { output({ type: "output", stream: "stdout", data: m[1] + "\n" }); return { exitCode: 0 }; }
      output({ type: "output", stream: "stderr", data: `bash: ${command.split(" ")[0]}: command not found\n` });
      return { exitCode: 127 };
    },
  };
  return { provider, commands, disks };
}

/** A scripted agent: each step reads the last computer result and decides the next command. */
function scripted(requests: RuntimeRequest[], plan: (request: RuntimeRequest, step: number) => string, failAt?: number): Runtime {
  return {
    id: "claude", atMostOnce: false, defaultModel: "test-model",
    async execute(request) {
      requests.push(request);
      const step = request.messages.filter((m) => m.role === "assistant" && /avraxe-run/.test(m.content)).length;
      if (failAt === step) throw new RuntimeError("Model request failed: HTTP 503", true, 503);
      return { text: plan(request, step), actualModel: "test-model", usage: { inputTokens: 10, outputTokens: 2, estimatedCostUsd: null, actualCostUsd: null } };
    },
  };
}
const run = (command: string) => "Let me check.\n```avraxe-run\n" + command + "\n```";

async function setup(plan: (request: RuntimeRequest, step: number) => string, failAt?: number) {
  const { db, drop } = await testDatabase();
  const requests: RuntimeRequest[] = [];
  const computers = fakeComputers();
  const registry = new RuntimeRegistry().register(scripted(requests, plan, failAt));
  const worker = new Worker({ db, registry, workerId: "computer-test", log: () => {}, cognition: false, pollMs: 50, workstations: computers.provider as any });
  const owner = await tenant(db, "Computers");
  const claude = await createAgent(db, owner.principal, { name: "Claude Code", role: "Engineer", runtime: "claude", model: "test-model" });
  const codex = await createAgent(db, owner.principal, { name: "Codex", role: "Engineer", runtime: "claude", model: "test-model" });
  const chat = async (agentId: string, message: string, principal = owner.principal) => {
    const { task } = await enqueueChat(db, registry, principal, agentId, { message });
    for (let i = 0; i < 200; i++) {
      const row = (await db.query("SELECT status, output, error, input_tokens FROM tasks WHERE id=$1", [task.id])).rows[0];
      if (["succeeded", "failed", "blocked", "cancelled"].includes(row.status) || row.status === "needs_review") return { id: task.id, ...row };
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("task did not finish");
  };
  await worker.start();
  return { db, worker, owner, claude, codex, requests, computers, chat, registry,
    async close() { await worker.stop(5_000); await drop(); } };
}

test("unit: run requests are parsed from one fenced avraxe-run block", () => {
  assert.equal(requestedCommand(run("git status")), "git status");
  assert.equal(requestedCommand("```avraxe-run\nls -la\n```"), "ls -la");
  assert.equal(requestedCommand("Run `echo hi` yourself"), null);
  assert.equal(requestedCommand("```bash\necho hi\n```"), null, "ordinary code blocks are advice, not requests");
  assert.equal(requestedCommand("```avraxe-run\n   \n```"), null);
});

test("an owner's task lets the agent run commands on its own computer and answer from the real output", async () => {
  const s = await setup((request, step) => {
    if (step === 0) return run("echo hello");
    if (step === 1) return run("frobnicate --now");
    const last = request.messages.at(-1)!.content;
    return `Done. Last exit code: ${/exit code: (\d+)/.exec(last)?.[1]}`;
  });
  try {
    // No computer yet: the agent is not offered the protocol and nothing runs.
    const before = await s.chat(s.claude.id, "say hi");
    assert.equal(before.status, "succeeded");
    assert.doesNotMatch(s.requests[0]!.messages[0]!.content, /AGENT COMPUTER/);
    assert.equal(s.computers.commands.length, 0);
    assert.equal(before.output.computer, undefined);

    await provisionWorkstation(s.db, s.owner.principal, s.claude.id, {}, s.computers.provider as any);
    s.requests.length = 0;
    const done = await s.chat(s.claude.id, "check the shell works");
    assert.equal(done.status, "succeeded", done.error);
    assert.match(s.requests[0]!.messages[0]!.content, /AGENT COMPUTER/);
    assert.deepEqual(s.computers.commands.map((c) => c.command), ["echo hello", "frobnicate --now"]);
    assert.equal(s.computers.commands[0]!.workspace, "agent-" + s.claude.id.replaceAll("-", ""));
    // The agent saw the real result of each command.
    const second = s.requests[1]!.messages.at(-1)!.content;
    assert.match(second, /command: echo hello\nexit code: 0\nstdout:\nhello/);
    const third = s.requests[2]!.messages.at(-1)!.content;
    assert.match(third, /exit code: 127/);
    assert.match(third, /command not found/);
    assert.equal(done.output.answer, "Done. Last exit code: 127");
    assert.deepEqual(done.output.computer.runs.map((r: Json) => [r.command, r.exitCode, r.completed]),
      [["echo hello", 0, true], ["frobnicate --now", 127, true]]);
    assert.equal(done.input_tokens, 30, "usage sums every model call");
    const events = await s.db.query("SELECT topic, payload FROM outbox WHERE topic='workstation.command_finished' ORDER BY id");
    assert.equal(events.rows.length, 2);
    assert.equal(events.rows[0].payload.by, "task:" + done.id);
  } finally {
    await s.close();
  }
});

test("each agent only reaches its own computer, and files persist between tasks", async () => {
  const s = await setup((request, step) => {
    const ask = request.messages.find((m) => m.role === "user")!.content;
    const cmd = /DO: (.*)$/m.exec(ask)?.[1];
    if (step === 0 && cmd) return run(cmd);
    return "result: " + request.messages.at(-1)!.content.replace(/\s+/g, " ");
  });
  try {
    await provisionWorkstation(s.db, s.owner.principal, s.claude.id, {}, s.computers.provider as any);
    await provisionWorkstation(s.db, s.owner.principal, s.codex.id, {}, s.computers.provider as any);
    assert.equal((await s.chat(s.claude.id, "DO: echo claude-secret > note.txt")).status, "succeeded");
    assert.match((await s.chat(s.claude.id, "DO: cat note.txt")).output.answer, /stdout: claude-secret/);
    const other = await s.chat(s.codex.id, "DO: cat note.txt");
    assert.match(other.output.answer, /exit code: 1 .*No such file/);
    assert.deepEqual([...s.computers.disks.keys()].sort(),
      ["agent-" + s.claude.id.replaceAll("-", ""), "agent-" + s.codex.id.replaceAll("-", "")].sort());
  } finally {
    await s.close();
  }
});

test("operators do not drive agent computers; step budget and failures after a command are bounded", async () => {
  const s = await setup(() => run("echo again"));
  try {
    await provisionWorkstation(s.db, s.owner.principal, s.claude.id, {}, s.computers.provider as any);
    const operator = await createPrincipal(s.db, s.owner.principal, { name: "op", role: "operator" });
    const asOperator = await s.chat(s.claude.id, "loop", await authenticate(s.db, "Bearer " + operator.token));
    assert.equal(asOperator.status, "succeeded");
    assert.equal(s.computers.commands.length, 0, "an operator's task gets no computer");

    const looping = await s.chat(s.claude.id, "loop");
    assert.equal(looping.status, "succeeded");
    assert.equal(s.computers.commands.length, MAX_COMPUTER_STEPS);
    assert.match(looping.output.answer, new RegExp(`Stopped after ${MAX_COMPUTER_STEPS} commands`));
    assert.doesNotMatch(looping.output.answer, /avraxe-run/);
  } finally {
    await s.close();
  }
  const f = await setup((_r, step) => step === 0 ? run("echo once") : "never", 1);
  try {
    await provisionWorkstation(f.db, f.owner.principal, f.claude.id, {}, f.computers.provider as any);
    const failed = await f.chat(f.claude.id, "run once then the model fails");
    assert.equal(failed.status, "failed", "a transient failure after a command is not replayed");
    assert.equal(f.computers.commands.length, 1);
  } finally {
    await f.close();
  }
});
