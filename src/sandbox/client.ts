import { readFileSync } from "node:fs";

/**
 * Typed client for the sandbox broker, for kernel code (capabilities, worker).
 * The broker trusts the tenant and agent ids it is given: callers must pass the
 * authenticated principal's tenant and the agent the operation runs for.
 * Contract: docs/EXECUTION_INFRA_API.md.
 */

export type SandboxNetwork = "none" | "egress";

export interface SandboxSession {
  sessionId: string;
  tenantId: string;
  agentId: string;
  workspace: string;
  profile: string;
  network: SandboxNetwork;
  limits: { memoryMb: number; cpus: number; pids: number };
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
  busy: boolean;
  overQuota: boolean;
  recovered: boolean;
}

export interface ExecResult {
  auditId: string;
  sessionId: string;
  exitCode: number | null;
  timedOut: boolean;
  /** The sandbox was destroyed (deadline backstop); open a new session (the workspace persists). */
  terminated: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  overQuota: boolean;
}

export class SandboxError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
  /** Maps to the kernel's failure causes (src/operations/registry.ts FailureCause). */
  get failureCause(): "authorization" | "tool_unavailable" | "insufficient_context" | "technical" | "security" {
    if (this.status === 401) return "security";
    if (this.status === 403) return "authorization";
    if (this.status === 400 || this.status === 413) return "insufficient_context";
    if (this.status === 429 || this.status === 503 || this.status === 507 || this.status === 0) return "tool_unavailable";
    return "technical";
  }
}

export interface SandboxClientOptions {
  url: string;
  token: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export class SandboxClient {
  readonly #url: string;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;

  constructor(options: SandboxClientOptions) {
    this.#url = options.url.replace(/\/$/, "");
    this.#token = options.token;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#maxResponseBytes = options.maxResponseBytes ?? 16_000_000;
  }

  async #call<T>(method: string, path: string, body?: unknown, timeoutMs = this.#timeoutMs, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.#url + path, {
        method, redirect: "error",
        headers: { Authorization: `Bearer ${this.#token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
    } catch (error) {
      throw new SandboxError(0, "BROKER_UNREACHABLE", `Sandbox broker unreachable: ${error instanceof Error ? error.message : error}`);
    }
    const chunks: Uint8Array[] = [];
    const reader = res.body?.getReader();
    let size = 0;
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > this.#maxResponseBytes) throw new SandboxError(502, "BROKER_RESPONSE_LIMIT", "Broker response exceeded the read budget");
        chunks.push(value);
      }
    } finally {
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
    let json: Record<string, unknown>;
    try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; }
    catch { throw new SandboxError(res.status, "BROKER_INVALID_RESPONSE", "Broker returned invalid JSON"); }
    if (!res.ok) throw new SandboxError(res.status, String(json.code ?? "ERROR"), String(json.error ?? `HTTP ${res.status}`));
    return json as T;
  }

  health() { return this.#call<Record<string, unknown>>("GET", "/v1/health"); }
  profiles(tenantId?: string) {
    return this.#call<{ id: string; image: string; description: string; available: boolean; permitted?: boolean }[]>(
      "GET", `/v1/profiles${tenantId ? `?tenantId=${tenantId}` : ""}`);
  }
  limits(tenantId: string) { return this.#call<Record<string, unknown>>("GET", `/v1/limits?tenantId=${tenantId}`); }

  openSession(request: {
    tenantId: string; agentId: string; workspace?: string; profile?: string; network?: SandboxNetwork;
    memoryMb?: number; cpus?: number; pids?: number; ttlSeconds?: number; reuse?: boolean;
  }) {
    return this.#call<SandboxSession>("POST", "/v1/sessions", request, 120_000);
  }
  listSessions(tenantId: string) { return this.#call<SandboxSession[]>("GET", `/v1/sessions?tenantId=${tenantId}`); }
  getSession(tenantId: string, sessionId: string) { return this.#call<SandboxSession>("GET", `/v1/sessions/${sessionId}?tenantId=${tenantId}`); }
  closeSession(tenantId: string, sessionId: string) { return this.#call<{ closed: boolean }>("DELETE", `/v1/sessions/${sessionId}?tenantId=${tenantId}`); }

  exec(tenantId: string, sessionId: string, request: {
    argv: string[]; cwd?: string; env?: Record<string, string>; secrets?: string[]; timeoutMs?: number; maxOutputBytes?: number;
  }, signal?: AbortSignal) {
    return this.#call<ExecResult>("POST", `/v1/sessions/${sessionId}/exec`, { tenantId, ...request }, (request.timeoutMs ?? 60_000) + 30_000, signal);
  }

  writeFile(tenantId: string, sessionId: string, path: string, content: Buffer | string, mode?: number) {
    return this.#call<{ path: string; bytes: number }>("PUT", `/v1/sessions/${sessionId}/files`, {
      tenantId, path, mode, contentBase64: Buffer.from(content).toString("base64"),
    }, 120_000);
  }
  async readFile(tenantId: string, sessionId: string, path: string): Promise<Buffer> {
    const r = await this.#call<{ contentBase64: string }>("GET",
      `/v1/sessions/${sessionId}/files?tenantId=${tenantId}&path=${encodeURIComponent(path)}`, undefined, 120_000);
    return Buffer.from(r.contentBase64, "base64");
  }
}

/** From AVRAXE_SANDBOX_URL and AVRAXE_SANDBOX_TOKEN(_FILE); null when the sandbox is not deployed. */
export function sandboxClientFromEnv(env: NodeJS.ProcessEnv = process.env): SandboxClient | null {
  const url = env.AVRAXE_SANDBOX_URL?.trim();
  if (!url) return null;
  const token = (env.AVRAXE_SANDBOX_TOKEN_FILE ? readFileSync(env.AVRAXE_SANDBOX_TOKEN_FILE, "utf8") : env.AVRAXE_SANDBOX_TOKEN ?? "").trim();
  if (!token) throw new Error("AVRAXE_SANDBOX_URL is set but AVRAXE_SANDBOX_TOKEN(_FILE) is not");
  return new SandboxClient({ url, token });
}
