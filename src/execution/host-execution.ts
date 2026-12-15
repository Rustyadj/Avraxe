import { readFileSync } from "node:fs";
import { RuntimeError } from "../runtimes/runtime.ts";

/** Client side of the host operations service (src/runtimes/host-ops.ts). */
export interface HostOpsClient { url: string; apiKey: string }

export interface HostJob {
  id: string; status: "running" | "succeeded" | "failed" | "timed_out" | "cancelled"; exitCode: number | null;
  elapsedSeconds: number; stdout: string; stderr: string;
}

/** Host-ops settings from the environment (app and worker containers); null when not configured. */
export function hostOpsFromEnv(env: NodeJS.ProcessEnv): HostOpsClient | null {
  const url = env.AVRAXE_HOST_OPS_URL?.trim();
  if (!url) return null;
  const file = env.AVRAXE_HOST_OPS_KEY_FILE;
  let apiKey = env.AVRAXE_HOST_OPS_KEY ?? "";
  if (file) { try { apiKey = readFileSync(file, "utf8"); } catch { apiKey = ""; } }
  apiKey = apiKey.trim();
  return apiKey.length >= 32 ? { url: url.replace(/\/+$/, ""), apiKey } : null;
}

async function call(client: HostOpsClient, method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal): Promise<HostJob> {
  let response: Response;
  try {
    response = await fetch(client.url + path, { method, redirect: "manual", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
      headers: { authorization: `Bearer ${client.apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new RuntimeError("The execution environment (host operations) is unreachable", true);
  }
  const json = await response.json().catch(() => ({})) as Record<string, any>;
  if (!response.ok) throw new RuntimeError(`Execution environment refused: ${json.error?.message ?? `HTTP ${response.status}`}`, response.status === 429 || response.status >= 500);
  return json as HostJob;
}

/**
 * Run a Claude Code or Codex agent with full tools on the host and wait for it to finish.
 * If the caller aborts (cancel, lease loss, shutdown) the job is cancelled too.
 */
export async function runHostAgent(client: HostOpsClient, input: { runtime: "claude" | "codex"; instruction: string; model?: string | null; cwd?: string },
  signal: AbortSignal, timeoutSeconds = 3 * 3600): Promise<HostJob> {
  let job = await call(client, "POST", "/v1/jobs", { kind: "agent", runtime: input.runtime, instruction: input.instruction.slice(0, 40_000),
    cwd: input.cwd, timeoutSeconds, waitSeconds: 30 }, signal);
  const cancel = () => { void call(client, "POST", `/v1/jobs/${job.id}/cancel`, {}).catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (job.status === "running") {
      signal.throwIfAborted();
      job = await call(client, "GET", `/v1/jobs/${job.id}?waitSeconds=45&limit=60000`, undefined, signal);
    }
    return job;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
