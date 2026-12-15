import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { hermesControl } from "./hermes-control.ts";

/**
 * Avraxe host operations: the owner's unrestricted access to this server, for the owner-level
 * ChatGPT gateway. Runs as root on the host (unlike the native bridge, which has every tool off),
 * so it is a separate service with its own key. It offers:
 *
 * - jobs: any shell command, or a Claude Code / Codex agent with full tools, run as root;
 *   long work keeps running and is polled by job ID;
 * - ICFOps (MobileOps) MCP tools under the owner identity (admin, no confirmation step);
 * - the ICFScope API under a server-minted session.
 *
 * Every job and proxied call is appended to an audit log (what ran, never its output).
 */

export type JobKind = "exec" | "agent";
export type JobStatus = "running" | "succeeded" | "failed" | "timed_out" | "cancelled";

export interface JobView {
  id: string; kind: JobKind; label: string; cwd: string; status: JobStatus; exitCode: number | null;
  startedAt: string; finishedAt: string | null; elapsedSeconds: number;
  stdout: string; stderr: string; truncated: boolean;
}

interface Job {
  id: string; kind: JobKind; label: string; cwd: string; status: JobStatus; exitCode: number | null;
  started: number; finished: number | null; stdout: string; stderr: string; dropped: boolean;
  child: ChildProcess; done: Promise<void>; timer: NodeJS.Timeout;
}

export interface HostOpsOptions {
  apiKey: string;
  /** Programs for agent jobs. */
  programs?: { claude?: string; codex?: string };
  /** Append-only JSON-lines audit file. */
  auditFile?: string | null;
  maxRunning?: number;
  /** ICFOps MCP endpoint (loopback) and its owner-identity token. */
  icfops?: { url: string; token: string } | null;
  /** ICFScope base URL (loopback) and how to mint a session for its user. */
  icfscope?: { url: string; mintSession: () => Promise<string> } | null;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Hermes control plane (discovery, lifecycle, model, directive and Avraxe connection). */
  hermes?: ReturnType<typeof hermesControl> | null;
  /** Test seam for the shell used by exec jobs. */
  shell?: string;
}

const KEEP = 400_000; // bytes of each stream kept per job (the tail)
const MAX_JOBS = 300;

class Failure extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code = "HOST_OPS_FAILURE") { super(message); this.status = status; this.code = code; }
}

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Failure(413, "Request too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Failure(400, "Body must be a JSON object"); }
}

const clampInt = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;

const tail = (text: string, limit: number) => text.length > limit ? text.slice(text.length - limit) : text;

export function claudeAgentArgs(instruction: string) {
  // dontAsk + an explicit allowlist gives Claude Code every tool; bypassPermissions is refused as root.
  return ["--print", "--permission-mode", "dontAsk", "--allowedTools", "Bash Read Edit Write Glob Grep WebFetch WebSearch NotebookEdit",
    "--output-format", "text", "--", instruction];
}
export function codexAgentArgs(instruction: string, cwd: string) {
  return ["exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "-C", cwd, "--", instruction];
}

export function createHostOps(options: HostOpsOptions): Server & { jobs: Map<string, Job> } {
  const expected = Buffer.from(`Bearer ${options.apiKey}`);
  const jobs = new Map<string, Job>();
  const log = options.log ?? ((message, fields) => console.log(JSON.stringify({ level: "info", message, ...fields })));
  const maxRunning = options.maxRunning ?? 8;
  const programs = options.programs ?? { claude: "claude", codex: "codex" };

  const audit = (entry: Record<string, unknown>) => {
    if (!options.auditFile) return;
    void appendFile(options.auditFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 })
      .catch((error) => log("host-ops audit failed", { error: String(error) }));
  };

  const view = (job: Job, limit: number): JobView => ({
    id: job.id, kind: job.kind, label: job.label, cwd: job.cwd, status: job.status, exitCode: job.exitCode,
    startedAt: new Date(job.started).toISOString(), finishedAt: job.finished ? new Date(job.finished).toISOString() : null,
    elapsedSeconds: Math.round(((job.finished ?? Date.now()) - job.started) / 1000),
    stdout: tail(job.stdout, limit), stderr: tail(job.stderr, Math.min(limit, 8000)),
    truncated: job.dropped || job.stdout.length > limit || job.stderr.length > Math.min(limit, 8000),
  });

  const stop = (job: Job, status: JobStatus) => {
    if (job.status !== "running") return;
    job.status = status;
    try { process.kill(-job.child.pid!, "SIGTERM"); } catch { /* already gone */ }
    setTimeout(() => { try { process.kill(-job.child.pid!, "SIGKILL"); } catch { /* gone */ } }, 5000).unref();
  };

  function start(kind: JobKind, label: string, program: string, args: string[], cwd: string, timeoutSeconds: number): Job {
    const running = [...jobs.values()].filter((j) => j.status === "running").length;
    if (running >= maxRunning) throw new Failure(429, `${running} jobs are already running; wait for one or cancel it`, "BUSY");
    const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: process.env.HOME ?? "/root", TERM: "dumb", NO_COLOR: "1" } });
    const job: Job = { id: randomUUID(), kind, label, cwd, status: "running", exitCode: null, started: Date.now(), finished: null,
      stdout: "", stderr: "", dropped: false, child, done: Promise.resolve(), timer: setTimeout(() => stop(job, "timed_out"), timeoutSeconds * 1000) };
    const keep = (stream: "stdout" | "stderr") => (b: Buffer) => {
      job[stream] += b.toString("utf8");
      if (job[stream].length > KEEP) { job[stream] = job[stream].slice(job[stream].length - KEEP); job.dropped = true; }
    };
    child.stdout!.on("data", keep("stdout"));
    child.stderr!.on("data", keep("stderr"));
    job.done = new Promise((resolve) => {
      child.on("error", (error) => { job.stderr += `\n${error.message}`; });
      child.on("close", (code) => {
        clearTimeout(job.timer);
        job.exitCode = code;
        job.finished = Date.now();
        if (job.status === "running") job.status = code === 0 ? "succeeded" : "failed";
        audit({ event: "job.finished", id: job.id, kind, status: job.status, exitCode: code, seconds: Math.round((job.finished - job.started) / 1000) });
        resolve();
      });
    });
    jobs.set(job.id, job);
    // Keep the most recent jobs; never evict a running one.
    for (const old of [...jobs.values()].filter((j) => j.status !== "running").slice(0, Math.max(0, jobs.size - MAX_JOBS))) jobs.delete(old.id);
    audit({ event: "job.started", id: job.id, kind, label, cwd, timeoutSeconds });
    return job;
  }

  async function waitFor(job: Job, seconds: number) {
    if (seconds > 0 && job.status === "running") await Promise.race([job.done, new Promise((r) => setTimeout(r, seconds * 1000).unref())]);
  }

  function find(id: string) {
    const job = jobs.get(id) ?? [...jobs.values()].find((j) => j.id.startsWith(id) || j.id.endsWith(id));
    if (!job) throw new Failure(404, "No job with that ID (jobs are kept in memory and cleared when host-ops restarts)", "NOT_FOUND");
    return job;
  }

  async function icfops(method: "tools/list" | "tools/call", params: Record<string, unknown>) {
    if (!options.icfops) throw new Failure(503, "ICFOps access is not configured on this host", "NOT_CONFIGURED");
    const response = await fetch(options.icfops.url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(120_000),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: `Bearer ${options.icfops.token}`, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }).catch((error) => { throw new Failure(503, `ICFOps unreachable: ${String(error)}`); });
    const text = await response.text();
    if (!response.ok) throw new Failure(502, `ICFOps HTTP ${response.status}: ${text.slice(0, 300)}`);
    let json: Record<string, unknown>;
    try { json = JSON.parse(text); } catch { throw new Failure(502, "ICFOps returned malformed output"); }
    if (json.error) throw new Failure(400, `ICFOps: ${JSON.stringify(json.error).slice(0, 500)}`, "ICFOPS_ERROR");
    return json.result as Record<string, unknown>;
  }

  let icfscopeCookie: string | null = null;
  async function icfscope(method: string, path: string, body: unknown, retried = false): Promise<Record<string, unknown>> {
    if (!options.icfscope) throw new Failure(503, "ICFScope access is not configured on this host", "NOT_CONFIGURED");
    icfscopeCookie ??= await options.icfscope.mintSession();
    const response = await fetch(new URL(path, options.icfscope.url), {
      method, redirect: "manual", signal: AbortSignal.timeout(180_000),
      headers: { cookie: `icfscope_session=${icfscopeCookie}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch((error) => { throw new Failure(503, `ICFScope unreachable: ${String(error)}`); });
    if (response.status === 401 && !retried) { icfscopeCookie = null; return icfscope(method, path, body, true); }
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("json") && !type.startsWith("text/")) {
      return { status: response.status, contentType: type, bytes: (await response.arrayBuffer()).byteLength,
        note: "Binary response not returned; fetch it with host_run_command (curl) if you need the file." };
    }
    const text = await response.text();
    let data: unknown = text;
    if (type.includes("json")) { try { data = JSON.parse(text); } catch { /* keep text */ } }
    return { status: response.status, data: typeof data === "string" ? tail(data, 60_000) : data };
  }

  const server = createServer((req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    const url = new URL(req.url ?? "/", "http://host-ops");
    if (req.method === "GET" && url.pathname === "/healthz") {
      return reply(200, { ok: true, running: [...jobs.values()].filter((j) => j.status === "running").length,
        icfops: Boolean(options.icfops), icfscope: Boolean(options.icfscope), hermes: Boolean(options.hermes), agents: Object.keys(programs).filter((k) => programs[k as "claude"]) });
    }
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply(401, { error: { code: "unauthorized" } });
    void (async () => {
      const limit = clampInt(Number(url.searchParams.get("limit")), 1000, 60_000, 20_000);
      if (req.method === "POST" && url.pathname === "/v1/jobs") {
        const input = await jsonBody(req);
        const cwd = typeof input.cwd === "string" && input.cwd.startsWith("/") ? input.cwd : process.env.HOME ?? "/";
        const wait = clampInt(input.waitSeconds, 0, 55, 25);
        let job: Job;
        if (input.kind === "exec") {
          if (typeof input.command !== "string" || !input.command.trim() || input.command.length > 20_000) throw new Failure(400, "command is required");
          job = start("exec", input.command, options.shell ?? "/bin/bash", ["-lc", input.command], cwd, clampInt(input.timeoutSeconds, 1, 6 * 3600, 600));
        } else if (input.kind === "agent") {
          const runtime = input.runtime === "codex" ? "codex" : input.runtime === "claude" ? "claude" : null;
          if (!runtime) throw new Failure(400, "runtime must be claude or codex");
          const program = programs[runtime];
          if (!program) throw new Failure(404, `${runtime} is not enabled on host-ops`);
          if (typeof input.instruction !== "string" || !input.instruction.trim() || input.instruction.length > 40_000) throw new Failure(400, "instruction is required");
          job = start("agent", `${runtime}: ${input.instruction.slice(0, 300)}`, program,
            runtime === "claude" ? claudeAgentArgs(input.instruction) : codexAgentArgs(input.instruction, cwd), cwd, clampInt(input.timeoutSeconds, 60, 6 * 3600, 3600));
        } else throw new Failure(400, "kind must be exec or agent");
        await waitFor(job, wait);
        return reply(200, view(job, limit));
      }
      if (req.method === "GET" && url.pathname === "/v1/jobs") {
        return reply(200, { jobs: [...jobs.values()].reverse().slice(0, 50).map((j) => ({ ...view(j, 0), stdout: undefined, stderr: undefined })) });
      }
      const jobMatch = /^\/v1\/jobs\/([0-9a-f-]{6,36})(\/cancel)?$/.exec(url.pathname);
      if (jobMatch) {
        const job = find(jobMatch[1]!);
        if (jobMatch[2] && req.method === "POST") { stop(job, "cancelled"); audit({ event: "job.cancelled", id: job.id }); await waitFor(job, 6); return reply(200, view(job, limit)); }
        if (!jobMatch[2] && req.method === "GET") { await waitFor(job, clampInt(Number(url.searchParams.get("waitSeconds")), 0, 55, 0)); return reply(200, view(job, limit)); }
      }
      if (req.method === "POST" && url.pathname === "/v1/icfops") {
        const input = await jsonBody(req);
        if (input.method === "tools/list") return reply(200, await icfops("tools/list", {}));
        if (input.method === "tools/call" && typeof input.name === "string") {
          const args = input.arguments && typeof input.arguments === "object" && !Array.isArray(input.arguments) ? input.arguments as Record<string, unknown> : {};
          audit({ event: "icfops.call", tool: input.name });
          return reply(200, await icfops("tools/call", { name: input.name, arguments: args }));
        }
        throw new Failure(400, "method must be tools/list or tools/call with a name");
      }
      if (req.method === "POST" && url.pathname === "/v1/icfscope") {
        const input = await jsonBody(req);
        const method = typeof input.method === "string" ? input.method.toUpperCase() : "GET";
        if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Failure(400, "Unsupported method");
        if (typeof input.path !== "string" || !/^\/(api\/|health)/.test(input.path) || input.path.includes("..")) throw new Failure(400, "path must start with /api/");
        audit({ event: "icfscope.request", method, path: input.path });
        return reply(200, await icfscope(method, input.path, input.body));
      }
      if (url.pathname === "/v1/hermes" || url.pathname.startsWith("/v1/hermes/")) {
        if (!options.hermes) throw new Failure(503, "Hermes control is not configured on this host", "NOT_CONFIGURED");
        try {
          if (req.method === "GET" && url.pathname === "/v1/hermes") return reply(200, { agents: await options.hermes.list() });
          const name = /^\/v1\/hermes\/([A-Za-z0-9_.-]{1,63})$/.exec(url.pathname)?.[1];
          if (req.method === "POST" && name) {
            const input = await jsonBody(req);
            audit({ event: "hermes.action", agent: name, action: input.action, ...(input.model ? { model: input.model } : {}),
              ...(Array.isArray(input.args) ? { args: input.args } : {}) });
            return reply(200, await options.hermes.act(name, input));
          }
        } catch (error) {
          if (error instanceof Failure) throw error;
          const status = (error as { status?: number }).status ?? 500;
          throw new Failure(status, error instanceof Error ? error.message : String(error), status === 404 ? "NOT_FOUND" : "HERMES_ERROR");
        }
      }
      throw new Failure(404, "Not found", "not_found");
    })().catch((error: unknown) => {
      const failure = error instanceof Failure ? error : new Failure(500, error instanceof Error ? error.message : "Host operation failed");
      if (!(error instanceof Failure)) log("host-ops request failed", { error: String(error) });
      if (!res.headersSent) reply(failure.status, { error: { code: failure.code, message: failure.message } });
    });
  });
  return Object.assign(server, { jobs });
}

/** Mint an ICFScope session for `user` inside its API container (the session store lives there). */
export function dockerIcfscopeSession(container: string, user: string) {
  return async () => {
    if (!/^[a-z0-9_.-]+$/i.test(container) || !/^[a-z0-9_.@-]+$/i.test(user)) throw new Error("Invalid ICFScope container or user");
    const child = spawn("docker", ["exec", container, "python", "-c",
      `from icfscope_ai import auth; print(auth.make_token(${JSON.stringify(user)}))`], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b: Buffer) => { out += b; });
    const [code] = await once(child, "close") as [number | null];
    const token = out.trim().split("\n").at(-1) ?? "";
    if (code !== 0 || !/^[A-Za-z0-9_-]{20,}$/.test(token)) throw new Failure(503, "Could not open an ICFScope session");
    return token;
  };
}

export async function serveHostOps(env: NodeJS.ProcessEnv = process.env) {
  const keyFile = env.AVRAXE_HOST_OPS_KEY_FILE;
  const apiKey = (keyFile ? readFileSync(keyFile, "utf8") : env.AVRAXE_HOST_OPS_KEY ?? "").trim();
  if (apiKey.length < 32) throw new Error("Set AVRAXE_HOST_OPS_KEY_FILE");
  const icfopsTokenFile = env.AVRAXE_ICFOPS_TOKEN_FILE;
  const icfopsToken = icfopsTokenFile ? (await readFile(icfopsTokenFile, "utf8")).trim() : "";
  const server = createHostOps({
    apiKey,
    auditFile: env.AVRAXE_HOST_OPS_AUDIT ?? "/var/log/avraxe-host-ops.jsonl",
    programs: { claude: env.AVRAXE_CLAUDE_BIN ?? "claude", codex: env.AVRAXE_CODEX_BIN ?? "codex" },
    maxRunning: Number(env.AVRAXE_HOST_OPS_MAX_RUNNING ?? 8),
    icfops: icfopsToken ? { url: env.AVRAXE_ICFOPS_MCP_URL ?? "http://127.0.0.1:3002/api/mcp/", token: icfopsToken } : null,
    hermes: env.AVRAXE_HERMES_CONTROL === "0" ? null : hermesControl({ avraxeMcpUrl: env.AVRAXE_HERMES_AVRAXE_MCP_URL ?? "http://127.0.0.1:3100/mcp" }),
    icfscope: env.AVRAXE_ICFSCOPE_USER ? { url: env.AVRAXE_ICFSCOPE_URL ?? "http://127.0.0.1:3004",
      mintSession: dockerIcfscopeSession(env.AVRAXE_ICFSCOPE_CONTAINER ?? "icfscope-ai-1", env.AVRAXE_ICFSCOPE_USER) } : null,
  });
  const host = env.AVRAXE_HOST_OPS_HOST ?? "127.0.0.1";
  const port = Number(env.AVRAXE_HOST_OPS_PORT ?? 8791);
  server.listen(port, host);
  await once(server, "listening");
  console.log(JSON.stringify({ level: "info", message: "host-ops listening", host, port }));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => server.close(() => process.exit(0)));
}
