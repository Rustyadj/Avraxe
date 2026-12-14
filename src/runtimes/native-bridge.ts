import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAiCompatibleRuntime } from "./openai-compatible.ts";
import type { Runtime, RuntimeMessage } from "./runtime.ts";

/**
 * Native runtime bridge.
 *
 * Agents whose runtime is `claude`, `codex` or `hermes` are executed by programs that live on the
 * host (the Claude Code and Codex CLIs with the owner's existing logins, and the Hermes agent
 * containers' API servers). The kernel keeps identity, memory, context assembly, leases and
 * retries; the bridge only turns an assembled request into text, exactly like any other runtime.
 *
 * The bridge speaks the Chat Completions protocol so the container side reuses
 * openAiCompatibleRuntime. Model names are `<model>` for claude/codex and `<target>` for hermes;
 * the runtime id selects the program.
 *
 * Claude Code and Codex run with every tool disabled (no shell, no files, no web, no MCP), so a
 * chat turn has no side effects beyond its cost. Hermes agents run their own tools, so a Hermes
 * turn is at-most-once: an interrupted dispatch is parked for review, never repeated.
 */

export const NATIVE_RUNTIMES = ["claude", "codex", "hermes"] as const;
type NativeRuntime = typeof NATIVE_RUNTIMES[number];

/** Container side: one runtime per native program, all pointed at the bridge. */
export function nativeBridgeRuntimes(options: { url: string; apiKey: string; timeoutMs?: number }): Runtime[] {
  const base = options.url.replace(/\/+$/, "");
  return NATIVE_RUNTIMES.map((id) => {
    const inner = openAiCompatibleRuntime({
      url: `${base}/v1/${id}/chat/completions`, apiKey: options.apiKey, defaultModel: null, timeoutMs: options.timeoutMs ?? 240_000,
    });
    return { id, atMostOnce: id === "hermes", defaultModel: null, execute: inner.execute };
  });
}

export function nativeBridgeFromEnv(env: NodeJS.ProcessEnv): Runtime[] {
  const url = env.AVRAXE_NATIVE_BRIDGE_URL?.trim();
  if (!url) return [];
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("AVRAXE_NATIVE_BRIDGE_URL must be a plain http origin on the host bridge network");
  }
  const file = env.AVRAXE_NATIVE_BRIDGE_KEY_FILE;
  const apiKey = (file ? readFileSync(file, "utf8") : env.AVRAXE_NATIVE_BRIDGE_KEY ?? "").trim();
  if (apiKey.length < 32) throw new Error("Set AVRAXE_NATIVE_BRIDGE_KEY_FILE to the bridge key (at least 32 characters)");
  return nativeBridgeRuntimes({ url, apiKey });
}

/**
 * The Hermes target names the bridge serves, read from its /healthz and cached for 15 s.
 * Null when the bridge cannot be reached, so callers can tell "none granted" from "unknown".
 */
export function bridgeHermesTargets(healthUrl: string, fetcher: typeof fetch = fetch, ttlMs = 15_000): () => Promise<string[] | null> {
  let cached: { at: number; value: string[] | null } | null = null;
  return async () => {
    if (cached && Date.now() - cached.at < ttlMs) return cached.value;
    const body = await fetcher(healthUrl, { signal: AbortSignal.timeout(3000) })
      .then(async (r) => (r.ok ? await r.json() as { ok?: unknown; hermes?: unknown } : null)).catch(() => null);
    const value = body?.ok === true && Array.isArray(body.hermes) ? body.hermes.map(String) : null;
    cached = { at: Date.now(), value };
    return value;
  };
}

// ---------------------------------------------------------------- host side

export interface HermesTarget { name: string; url: string; apiKey: string }

export interface BridgeOptions {
  apiKey: string;
  /** Programs the bridge may run. */
  programs: { claude?: string; codex?: string };
  hermes: HermesTarget[];
  /** Reasoning effort per CLI (Claude Code --effort, Codex model_reasoning_effort). Default medium. */
  effort?: { claude?: string; codex?: string };
  /** Concurrent executions per runtime; extra requests get a retryable 429. */
  concurrency?: number;
  timeoutMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Test seam: replaces process execution. */
  run?: (program: string, args: string[], signal: AbortSignal) => Promise<{ status: number | null; stdout: string; stderr: string }>;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

/** Flatten the kernel's assembled messages into one prompt for a single-shot CLI. */
/**
 * What a bridge chat turn can and cannot do. Claude Code and Codex run here with every tool disabled
 * (no shell, files, browser or network), so without this they may "call" tools in plain text and then
 * report empty output, which reads as a broken shell. Real execution has its own audited routes.
 */
export const EXECUTION_CONTEXT = [
  "EXECUTION CONTEXT: this is a conversational turn with no tools. You cannot run shell commands, read or write files,",
  "browse, or open any repository or host here, and nothing you write is executed. Never write tool-call markup",
  "(such as <invoke> or <function_calls>) and never claim to have run a command, read a file or seen output.",
  "When a request needs execution, say so in one sentence and name the route: the owner can run commands on your own",
  "isolated Avraxe computer from the Avraxe console or ChatGPT (run_on_agent_computer), and verified work goes through",
  "take_the_wheel. Otherwise do the useful part from your knowledge: plan, explain, and draft the exact commands or code.",
  "Do not refuse work you can do this way; refuse only what is unsafe or unauthorized, and say what would make it possible.",
].join(" ");

export function flatten(messages: RuntimeMessage[], reminder = ""): string {
  return messages.map((m) => `<<${m.role.toUpperCase()}>>\n${m.content}`).join("\n\n") +
    `\n\n<<INSTRUCTIONS>>\n${EXECUTION_CONTEXT}${reminder}\nAnswer the final USER message as the agent described in SYSTEM. Reply with the answer text only.`;
}

/** Tool-call markup written as text by a model that has no tools: the answer describes actions that never ran. */
export function simulatesTools(text: string): boolean {
  return /<\/?(?:[a-z]+:)?(?:invoke|function_calls|tool_use|tool_call)\b|<parameter name=/i.test(text);
}
const SIMULATION_REMINDER = " Your previous draft contained tool-call markup. You have no tools: answer in plain text only.";

async function defaultRun(program: string, args: string[], signal: AbortSignal) {
  const cwd = await mkdtemp(join(tmpdir(), "avraxe-bridge-"));
  try {
    const child = spawn(program, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
    const kill = () => { child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 3000).unref(); };
    signal.addEventListener("abort", kill, { once: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (b: Buffer) => { if (stdout.length < 2_000_000) stdout += b; });
    child.stderr.on("data", (b: Buffer) => { if (stderr.length < 100_000) stderr += b; });
    let status: number | null = null;
    try { [status] = await once(child, "close") as [number | null]; } finally { signal.removeEventListener("abort", kill); }
    return { status, stdout, stderr };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

class BridgeFailure extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code = "BRIDGE_FAILURE") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const EFFORT = /^[a-z]{2,10}$/;
function effortOf(value: string | undefined) {
  const effort = value?.trim() || "medium";
  if (!EFFORT.test(effort)) throw new Error("Invalid effort level");
  return effort;
}

function claudeArgs(model: string, prompt: string, effort = "medium") {
  return ["--print", "--effort", effort, "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--tools", "",
    "--permission-mode", "dontAsk", "--output-format", "json", "--max-turns", "1", "--model", model, "--", prompt];
}
function codexArgs(model: string, prompt: string, effort = "medium") {
  return ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json",
    "-c", `model_reasoning_effort="${effort}"`,
    "-c", "features.shell_tool=false", "-c", 'web_search="disabled"', "--model", model, "--", prompt];
}

function parseClaude(stdout: string) {
  let data: Record<string, unknown>;
  try { data = JSON.parse(stdout); } catch { throw new BridgeFailure(502, "Claude Code returned malformed output"); }
  if (data.stop_reason === "refusal") throw new BridgeFailure(403, "declined", "content_filter");
  if (data.is_error || data.subtype !== "success" || typeof data.result !== "string" || !data.result.trim()) {
    // Usage limits and transient session problems resolve on a later attempt.
    throw new BridgeFailure(503, `Claude Code did not complete (${String(data.terminal_reason ?? data.subtype ?? "unknown")})`);
  }
  const usage = (data.usage ?? {}) as Record<string, unknown>;
  const models = Object.keys((data.modelUsage ?? {}) as object);
  return { text: data.result, model: models[0] ?? null,
    usage: { prompt_tokens: Number(usage.input_tokens) || 0, completion_tokens: Number(usage.output_tokens) || 0 } };
}

function parseCodex(stdout: string) {
  const events = stdout.trim().split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  if (events.some((e) => e.type === "turn.failed" && ["content_filter", "content_policy_violation"].includes(e.error?.code))) {
    throw new BridgeFailure(403, "declined", "content_filter");
  }
  const messages = events.filter((e) => e.type === "item.completed" && e.item?.type === "agent_message" && typeof e.item.text === "string");
  const answer = messages.at(-1)?.item.text as string | undefined;
  if (!answer?.trim()) {
    const failure = events.findLast((e) => e.type === "turn.failed")?.error?.message;
    // A model the account cannot use will not start working on retry.
    if (typeof failure === "string" && /not supported|does not exist|unknown model|invalid model/i.test(failure)) {
      throw new BridgeFailure(400, `Codex refused the request: ${failure.slice(0, 200)}`);
    }
    throw new BridgeFailure(503, typeof failure === "string" ? `Codex did not complete: ${failure.slice(0, 200)}` : "Codex did not complete");
  }
  const usage = events.findLast((e) => e.type === "turn.completed")?.usage ?? {};
  return { text: answer, model: null, usage: { prompt_tokens: Number(usage.input_tokens) || 0, completion_tokens: Number(usage.output_tokens) || 0 } };
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 512 * 1024) throw new BridgeFailure(413, "Request too large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new BridgeFailure(400, "Body is not JSON"); }
}

export function createNativeBridge(options: BridgeOptions): Server {
  const expected = Buffer.from(`Bearer ${options.apiKey}`);
  const limit = options.concurrency ?? 2;
  const active = new Map<NativeRuntime, number>();
  const run = options.run ?? defaultRun;
  const log = options.log ?? ((message, fields) => console.log(JSON.stringify({ level: "info", message, ...fields })));
  const hermes = new Map(options.hermes.map((t) => [t.name, t]));
  const effort = { claude: effortOf(options.effort?.claude), codex: effortOf(options.effort?.codex) };

  async function complete(runtime: NativeRuntime, model: string, messages: RuntimeMessage[], signal: AbortSignal) {
    if (runtime === "hermes") {
      const target = hermes.get(model);
      if (!target) throw new BridgeFailure(404, "No Hermes agent with that name is granted to Avraxe", "model_not_found");
      const response = await fetch(target.url, {
        method: "POST", redirect: "error",
        headers: { "content-type": "application/json", authorization: `Bearer ${target.apiKey}` },
        body: JSON.stringify({ model: "hermes-agent", messages }),
        signal,
      }).catch(() => { throw new BridgeFailure(503, "Hermes agent unreachable"); });
      if (!response.ok) throw new BridgeFailure(response.status >= 500 || response.status === 429 ? 503 : 502, `Hermes HTTP ${response.status}`);
      const json = await response.json() as { choices?: { message?: { content?: unknown } }[]; usage?: Record<string, unknown> };
      const text = json.choices?.[0]?.message?.content;
      if (typeof text !== "string" || !text.trim()) throw new BridgeFailure(502, "Hermes returned no answer");
      return { text, model: `hermes:${model}`, usage: { prompt_tokens: Number(json.usage?.prompt_tokens) || 0, completion_tokens: Number(json.usage?.completion_tokens) || 0 } };
    }
    const program = options.programs[runtime];
    if (!program) throw new BridgeFailure(404, `${runtime} is not enabled on this bridge`, "model_not_found");
    const once = async (reminder: string) => {
      const prompt = flatten(messages, reminder);
      const result = await run(program, runtime === "claude" ? claudeArgs(model, prompt, effort.claude) : codexArgs(model, prompt, effort.codex), signal);
      if (signal.aborted) throw new BridgeFailure(504, "Timed out");
      if (runtime === "claude") {
        if (!result.stdout.trim()) throw new BridgeFailure(/auth|login/i.test(result.stderr) ? 502 : 503, "Claude Code produced no output");
        return parseClaude(result.stdout);
      }
      if (result.status !== 0 && /auth|login/i.test(result.stderr)) throw new BridgeFailure(502, "Codex is not logged in");
      return { ...parseCodex(result.stdout), model };
    };
    const first = await once("");
    if (!simulatesTools(first.text)) return first;
    log("bridge answer simulated tool calls; retrying once", { runtime });
    const second = await once(SIMULATION_REMINDER);
    if (!simulatesTools(second.text)) return second;
    // Never pass on an answer that narrates commands that did not run.
    throw new BridgeFailure(422, `${runtime === "claude" ? "Claude Code" : "Codex"} tried to use tools, which chat turns do not have. ` +
      "Use run_on_agent_computer for commands on the agent's computer, or take_the_wheel for verified work.", "TOOL_SIMULATION");
  }

  return createServer((req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    const started = performance.now();
    const match = /^\/v1\/(claude|codex|hermes)\/chat\/completions$/.exec(req.url ?? "");
    if (req.method === "GET" && req.url === "/healthz") return reply(200, { ok: true, runtimes: [
      ...(options.programs.claude ? ["claude"] : []), ...(options.programs.codex ? ["codex"] : []), ...(hermes.size ? ["hermes"] : [])],
      hermes: [...hermes.keys()] });
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply(401, { error: { code: "unauthorized" } });
    if (!match || req.method !== "POST") return reply(404, { error: { code: "not_found" } });
    const runtime = match[1] as NativeRuntime;
    void (async () => {
      const count = active.get(runtime) ?? 0;
      if (count >= limit) throw new BridgeFailure(429, "Bridge busy");
      active.set(runtime, count + 1);
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? 210_000);
      res.on("close", () => { if (!res.writableEnded) abort.abort(); });
      try {
        const input = await body(req);
        const model = typeof input.model === "string" && MODEL.test(input.model) ? input.model : null;
        if (!model) throw new BridgeFailure(400, "Invalid model");
        if (!Array.isArray(input.messages) || !input.messages.length || input.messages.length > 64) throw new BridgeFailure(400, "Invalid messages");
        const messages = input.messages.map((m) => {
          const v = m as Record<string, unknown>;
          if (!["system", "user", "assistant"].includes(String(v.role)) || typeof v.content !== "string") throw new BridgeFailure(400, "Invalid message");
          return { role: v.role as RuntimeMessage["role"], content: v.content };
        });
        const out = await complete(runtime, model, messages, abort.signal);
        log("bridge completion", { runtime, model, ms: Math.round(performance.now() - started), status: 200 });
        reply(200, { model: out.model ?? model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: out.text } }], usage: out.usage });
      } finally {
        clearTimeout(timer);
        active.set(runtime, (active.get(runtime) ?? 1) - 1);
      }
    })().catch((error: unknown) => {
      const failure = error instanceof BridgeFailure ? error : new BridgeFailure(503, "Bridge execution failed");
      log("bridge completion", { runtime, ms: Math.round(performance.now() - started), status: failure.status, error: failure.message });
      if (!res.headersSent) reply(failure.status, { error: { code: failure.code, message: failure.message } });
    });
  });
}

/** Read `API_SERVER_KEY` from a Hermes container's .env file. */
function hermesKey(file: string): string {
  const line = readFileSync(file, "utf8").split("\n").find((l) => l.startsWith("API_SERVER_KEY="));
  const key = line?.slice("API_SERVER_KEY=".length).trim().replace(/^["']|["']$/g, "");
  if (!key) throw new Error(`No API_SERVER_KEY in ${file}`);
  return key;
}

export function bridgeOptionsFromEnv(env: NodeJS.ProcessEnv): BridgeOptions & { host: string; port: number } {
  const keyFile = env.AVRAXE_NATIVE_BRIDGE_KEY_FILE;
  const apiKey = (keyFile ? readFileSync(keyFile, "utf8") : env.AVRAXE_NATIVE_BRIDGE_KEY ?? "").trim();
  if (apiKey.length < 32) throw new Error("Set AVRAXE_NATIVE_BRIDGE_KEY_FILE");
  const host = env.AVRAXE_NATIVE_BRIDGE_HOST ?? "127.0.0.1";
  const port = Number(env.AVRAXE_NATIVE_BRIDGE_PORT ?? 8790);
  const enabled = new Set((env.AVRAXE_NATIVE_BRIDGE_PROGRAMS ?? "claude,codex").split(",").map((s) => s.trim()).filter(Boolean));
  const targets = env.AVRAXE_NATIVE_BRIDGE_HERMES ? JSON.parse(env.AVRAXE_NATIVE_BRIDGE_HERMES) as unknown[] : [];
  const hermes = targets.map((entry) => {
    const t = entry as Record<string, unknown>;
    const url = new URL(String(t.url));
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("Hermes targets must be loopback");
    if (typeof t.name !== "string" || !/^[a-z0-9-]{1,40}$/.test(t.name)) throw new Error("Invalid Hermes target name");
    return { name: t.name, url: url.toString(), apiKey: hermesKey(String(t.envFile)) };
  });
  return {
    host, port, apiKey, hermes,
    programs: { ...(enabled.has("claude") ? { claude: env.AVRAXE_CLAUDE_BIN ?? "claude" } : {}),
      ...(enabled.has("codex") ? { codex: env.AVRAXE_CODEX_BIN ?? "codex" } : {}) },
    concurrency: Number(env.AVRAXE_NATIVE_BRIDGE_CONCURRENCY ?? 2),
    effort: { claude: env.AVRAXE_CLAUDE_EFFORT, codex: env.AVRAXE_CODEX_EFFORT },
  };
}

export async function serveNativeBridge(env: NodeJS.ProcessEnv = process.env) {
  const options = bridgeOptionsFromEnv(env);
  const server = createNativeBridge(options);
  server.listen(options.port, options.host);
  await once(server, "listening");
  console.log(JSON.stringify({ level: "info", message: "native bridge listening", host: options.host, port: options.port,
    hermes: options.hermes.map((t) => t.name), programs: Object.keys(options.programs) }));
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => server.close(() => process.exit(0)));
}
