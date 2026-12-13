import { createHmac, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { posix } from "node:path";
import { Docker, DockerError, ExecDeadline } from "./docker.ts";
import { encodeEgressScope, limitsFor, parseEgressScope, type Limits, type Network, type Policy } from "./policy.ts";
import { tarSingleFile, untarFirstFile } from "./tar.ts";

/**
 * The sandbox broker: the only Avraxe process with Docker access. It turns
 * narrow, validated requests from the kernel (app/worker) into containers whose
 * every security-relevant setting it chooses itself. Nothing in a request is
 * passed through to Docker as configuration.
 */

export interface BrokerConfig {
  docker: Docker;
  token: string;
  project: string;
  policy: () => Policy;
  sandboxUser: string; // uid:gid with no host account
  runtime: string | null; // e.g. "runsc" once installed; null = Docker default (runc)
  egressVolume: string | null; // named volume holding the egress proxy socket
  egressKey: Buffer | null;
  secretsDir: string | null; // root of tool credentials, one file per NAME
  auditDir: string | null;
  auditRetentionDays: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

interface Session {
  id: string;
  containerId: string;
  tenantId: string;
  agentId: string;
  workspace: string;
  volume: string;
  profile: string;
  network: Network;
  purpose?: "desktop";
  /** Authorized engagement scope bound into the egress credential; absent for ordinary sessions. */
  egressScope?: string[];
  memoryMb: number;
  cpus: number;
  pids: number;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number;
  busy: number;
  overQuota: boolean;
  recovered: boolean;
}

function hermesScope(scope: Pick<Session, "agentId" | "workspace" | "profile" | "network">) {
  return scope.workspace === "hermes-" + scope.agentId.replaceAll("-", "") && scope.profile === "agents" && scope.network === "egress";
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (message: string) => new HttpError(400, "BAD_REQUEST", message);
const denied = (message: string) => new HttpError(403, "POLICY_DENIED", message);
const missing = () => new HttpError(404, "NOT_FOUND", "No such session for this tenant");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKSPACE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_BODY = 16 * 1024 * 1024;
const LABEL = "avraxe.sandbox";
const AGENTD = "/opt/avraxe/agentd.py";
const PROCS = "/workspace/.avraxe/procs";
const PROCESS_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

interface ProcessStatus {
  name: string; kind: string; state: string; pid: number | null; exitCode: number | null; restarts: number;
  startedAt: string | null; restart: string; argv: string[]; secrets: string[]; logBytes: Record<string, number>;
}

function redactor(secrets: { name: string; value: string }[]) {
  return (text: string) => secrets.reduce((t, { name, value }) => (value.length >= 4 ? t.split(value).join(`[REDACTED:${name}]`) : t), text);
}

/** Redacts secrets in a stream. Only a tail that could begin a secret is held back, so ordinary output is not delayed. */
export class StreamRedactor {
  readonly #redact: (t: string) => string;
  readonly #values: string[];
  #pending = "";
  constructor(secrets: { name: string; value: string }[]) {
    this.#redact = redactor(secrets);
    this.#values = secrets.map((s) => s.value).filter((v) => v.length >= 4);
  }
  push(text: string): string {
    const all = this.#redact(this.#pending + text);
    let hold = 0;
    for (const v of this.#values) {
      for (let n = Math.min(v.length - 1, all.length); n > hold; n--) {
        if (all.endsWith(v.slice(0, n))) { hold = n; break; }
      }
    }
    this.#pending = all.slice(all.length - hold);
    return all.slice(0, all.length - hold);
  }
  end(): string { const rest = this.#redact(this.#pending); this.#pending = ""; return rest; }
}

/** Proxy credential for a sandbox. `user` is "<sessionId>.<tenantId>", so the proxy learns the tenant authentically. */
export const egressPassword = (key: Buffer, user: string) => createHmac("sha256", key).update("egress:" + user).digest("hex");

function str(value: unknown, name: string, max = 200): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw bad(`${name} must be a non-empty string of at most ${max} characters`);
  return value;
}
function int(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw bad(`${name} must be an integer in [${min}, ${max}]`);
  return value;
}
function num(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw bad(`${name} must be a number in [${min}, ${max}]`);
  return value;
}
function uuid(value: unknown, name: string): string {
  const s = str(value, name, 36).toLowerCase();
  if (!UUID.test(s)) throw bad(`${name} must be a UUID`);
  return s;
}
/** Paths are relative to /workspace and may not leave it. */
export function workspacePath(value: unknown): string {
  const raw = str(value, "path", 1024);
  if (raw.includes("\0")) throw bad("path contains a NUL byte");
  const resolved = posix.normalize(posix.join("/workspace", raw));
  if (resolved !== "/workspace" && !resolved.startsWith("/workspace/")) throw bad("path must stay inside /workspace");
  return resolved;
}

export class Broker {
  readonly #c: BrokerConfig;
  readonly #sessions = new Map<string, Session>();
  readonly #log: (message: string, fields?: Record<string, unknown>) => void;
  #reaper: NodeJS.Timeout | null = null;

  constructor(config: BrokerConfig) {
    this.#c = config;
    this.#log = config.log ?? ((message, fields) => console.log(JSON.stringify({ level: "info", time: new Date().toISOString(), message, ...fields })));
  }

  get sessionCount() { return this.#sessions.size; }

  /** Adopt sandboxes that survived a broker restart; remove the ones that did not. */
  async recover(): Promise<{ adopted: number; removed: number }> {
    const containers = await this.#c.docker.listContainers([`${LABEL}=1`, `${LABEL}.project=${this.#c.project}`]);
    let adopted = 0;
    let removed = 0;
    const now = Date.now();
    for (const c of containers) {
      const l = c.Labels;
      const expiresAt = Number(l[`${LABEL}.expires`]) * 1000;
      if (c.State !== "running" || !(expiresAt > now) || !l[`${LABEL}.session`]) {
        await this.#c.docker.removeContainer(c.Id);
        removed++;
        continue;
      }
      const limits = JSON.parse(l[`${LABEL}.limits`] ?? "{}") as { memoryMb?: number; cpus?: number; pids?: number };
      this.#sessions.set(l[`${LABEL}.session`]!, {
        id: l[`${LABEL}.session`]!, containerId: c.Id, tenantId: l[`${LABEL}.tenant`]!, agentId: l[`${LABEL}.agent`]!,
        workspace: l[`${LABEL}.workspace`]!, volume: l[`${LABEL}.volume`]!, profile: l[`${LABEL}.profile`]!,
        ...(l[`${LABEL}.purpose`] === "desktop" ? { purpose: "desktop" as const } : {}),
        ...(l[`${LABEL}.egressScope`] ? { egressScope: JSON.parse(l[`${LABEL}.egressScope`]!) as string[] } : {}),
        network: (l[`${LABEL}.network`] as Network) ?? "none", memoryMb: limits.memoryMb ?? 0, cpus: limits.cpus ?? 0, pids: limits.pids ?? 0,
        createdAt: c.Created * 1000, expiresAt, lastUsedAt: now, busy: 0, overQuota: false, recovered: true,
      });
      adopted++;
    }
    await this.audit({ event: "broker.recovered", adopted, removed });
    return { adopted, removed };
  }

  startReaper(intervalMs = 30_000) {
    this.#reaper = setInterval(() => void this.reap().catch((e) => this.#log("reap failed", { error: String(e) })), intervalMs);
    this.#reaper.unref();
  }
  stopReaper() { if (this.#reaper) clearInterval(this.#reaper); }

  async reap(): Promise<number> {
    const now = Date.now();
    const idleMs = this.#c.policy().global.idleTtlSeconds * 1000;
    let count = 0;
    for (const s of [...this.#sessions.values()]) {
      if (s.busy > 0) continue;
      if (now >= s.expiresAt || now - s.lastUsedAt >= idleMs) {
        await this.#destroy(s, now >= s.expiresAt ? "expired" : "idle");
        count++;
      }
    }
    await this.#pruneAudit().catch(() => undefined);
    return count;
  }

  async #destroy(s: Session, reason: string) {
    this.#sessions.delete(s.id);
    await this.#c.docker.removeContainer(s.containerId);
    await this.audit({ event: "session.closed", session: s.id, tenant: s.tenantId, agent: s.agentId, workspace: s.workspace, reason });
  }

  async health() {
    const docker = await this.#c.docker.ping().catch(() => false);
    const policy = this.#c.policy();
    const profiles = await Promise.all(Object.entries(policy.profiles).map(async ([id, p]) => ({
      id, image: p.image, description: p.description, available: docker ? await this.#c.docker.imageExists(p.image).catch(() => false) : false,
    })));
    let runtime = { name: this.#c.runtime ?? "default", available: docker };
    if (docker && this.#c.runtime) {
      const info = await this.#c.docker.info().catch(() => null);
      runtime = { name: this.#c.runtime, available: Boolean(info && this.#c.runtime in info.Runtimes) };
    }
    return {
      ok: docker && runtime.available && profiles.some((p) => p.available),
      docker, runtime, egress: Boolean(this.#c.egressVolume && this.#c.egressKey), profiles,
      sessions: this.#sessions.size, maxSessions: policy.global.maxSessions,
    };
  }

  #session(id: unknown, tenantId: string): Session {
    const s = typeof id === "string" ? this.#sessions.get(id) : undefined;
    if (!s || s.tenantId !== tenantId) throw missing(); // another tenant's session is indistinguishable from none
    return s;
  }

  async createSession(body: Record<string, unknown>) {
    const tenantId = uuid(body.tenantId, "tenantId");
    const agentId = uuid(body.agentId, "agentId");
    const workspace = str(body.workspace ?? "default", "workspace", 40);
    if (!WORKSPACE.test(workspace)) throw bad("workspace must match [a-z0-9][a-z0-9-]{0,39}");
    const policy = this.#c.policy();
    const limits = limitsFor(policy, tenantId);
    const profile = str(body.profile ?? "shell", "profile", 31);
    if (!(profile in policy.profiles)) throw bad(`unknown profile ${profile}`);
    if (!limits.profiles.includes(profile)) throw denied(`profile ${profile} is not permitted for this tenant`);
    const network = str(body.network ?? "none", "network", 10) as Network;
    if (network !== "none" && network !== "egress") throw bad("network must be none or egress");
    if (!limits.network.includes(network)) throw denied(`network ${network} is not permitted for this tenant`);
    const purpose = body.purpose;
    if (purpose !== undefined && (purpose !== "desktop" || profile !== "browser" || network !== "none")) {
      throw bad("Desktop sessions require the browser profile with network denied");
    }
    if (/^hermes-[0-9a-f]{32}$/.test(workspace) && !hermesScope({ agentId, workspace, profile, network })) {
      throw denied("Hermes workspace belongs to its model session");
    }
    if (network === "egress" && !(this.#c.egressVolume && this.#c.egressKey)) throw new HttpError(503, "EGRESS_UNAVAILABLE", "The egress proxy is not configured");
    let egressScope: string[] | undefined;
    if (body.egressScope !== undefined) {
      if (network !== "egress") throw bad("egressScope requires network egress");
      try { egressScope = parseEgressScope(body.egressScope); } catch (error) { throw bad((error as Error).message); }
    }
    const memoryMb = int(body.memoryMb, "memoryMb", Math.min(512, limits.maxMemoryMb), 64, limits.maxMemoryMb);
    const cpus = num(body.cpus, "cpus", Math.min(1, limits.maxCpus), 0.1, limits.maxCpus);
    const pids = int(body.pids, "pids", Math.min(256, limits.maxPids), 16, limits.maxPids);
    const ttl = int(body.ttlSeconds, "ttlSeconds", Math.min(3600, policy.global.maxTtlSeconds), 60, policy.global.maxTtlSeconds);

    const mine = [...this.#sessions.values()].filter((s) => s.tenantId === tenantId);
    if (body.reuse === true) {
      const existing = mine.find((s) => s.agentId === agentId && s.workspace === workspace && s.profile === profile &&
        s.network === network && s.purpose === purpose && JSON.stringify(s.egressScope) === JSON.stringify(egressScope) && s.expiresAt > Date.now());
      if (existing) {
        existing.lastUsedAt = Date.now();
        return this.#view(existing);
      }
    }
    if (mine.length >= limits.maxSessions) throw new HttpError(429, "QUOTA_EXCEEDED", `tenant session limit ${limits.maxSessions} reached`);
    const usedMb = mine.reduce((n, s) => n + s.memoryMb, 0);
    const usedCpus = mine.reduce((n, s) => n + s.cpus, 0);
    if (usedMb + memoryMb > limits.maxTotalMemoryMb) throw new HttpError(429, "QUOTA_EXCEEDED", `tenant memory quota ${limits.maxTotalMemoryMb} MB reached (${usedMb} MB in use)`);
    if (usedCpus + cpus > limits.maxTotalCpus + 1e-9) throw new HttpError(429, "QUOTA_EXCEEDED", `tenant CPU quota ${limits.maxTotalCpus} reached (${usedCpus} in use)`);
    if (this.#sessions.size >= policy.global.maxSessions) throw new HttpError(429, "QUOTA_EXCEEDED", "host session limit reached");
    const image = policy.profiles[profile]!.image;
    if (!(await this.#c.docker.imageExists(image))) throw new HttpError(503, "PROFILE_UNAVAILABLE", `image for profile ${profile} is not installed`);

    // One volume per tenant workspace: persists across sessions, never shared between tenants.
    const volume = `${this.#c.project}-ws-${createHash("sha256").update(tenantId + "/" + workspace).digest("hex").slice(0, 24)}`;
    await this.#c.docker.createVolume(volume, {
      [`${LABEL}.workspace`]: workspace, [`${LABEL}.tenant`]: tenantId, [`${LABEL}.project`]: this.#c.project,
    });
    const existingVolume = await this.#c.docker.inspectVolume(volume);
    if (existingVolume.Labels?.[`${LABEL}.tenant`] !== tenantId) throw denied("workspace volume belongs to another tenant");

    // Session ids are UUIDs, like every other Avraxe id (the kernel validates them as such).
    const id = randomUUID();
    const now = Date.now();
    const expiresAt = now + ttl * 1000;
    const env = ["HOME=/workspace", "LANG=C.UTF-8", `AVRAXE_SESSION=${id}`];
    const mounts: unknown[] = [{ Type: "volume", Source: volume, Target: "/workspace" }];
    if (network === "egress") {
      const user = egressScope ? `${id}.${tenantId}.${encodeEgressScope(egressScope)}` : `${id}.${tenantId}`;
      const proxy = `http://${user}:${egressPassword(this.#c.egressKey!, user)}@127.0.0.1:3128`;
      env.push(`HTTP_PROXY=${proxy}`, `HTTPS_PROXY=${proxy}`, `http_proxy=${proxy}`, `https_proxy=${proxy}`, "NO_PROXY=localhost,127.0.0.1");
      mounts.push({ Type: "volume", Source: this.#c.egressVolume, Target: "/run/egress", ReadOnly: true });
    }
    const labels: Record<string, string> = {
      [LABEL]: "1", [`${LABEL}.project`]: this.#c.project, [`${LABEL}.session`]: id, [`${LABEL}.tenant`]: tenantId,
      [`${LABEL}.agent`]: agentId, [`${LABEL}.workspace`]: workspace, [`${LABEL}.volume`]: volume, [`${LABEL}.profile`]: profile,
      [`${LABEL}.network`]: network, [`${LABEL}.expires`]: String(Math.floor(expiresAt / 1000)),
      [`${LABEL}.limits`]: JSON.stringify({ memoryMb, cpus, pids }),
      ...(purpose ? { [`${LABEL}.purpose`]: purpose } : {}),
      ...(egressScope ? { [`${LABEL}.egressScope`]: JSON.stringify(egressScope) } : {}),
    };
    const spec = {
      Image: image,
      Cmd: ["/usr/local/bin/sandbox-init"],
      User: this.#c.sandboxUser,
      WorkingDir: "/workspace",
      Env: env,
      Labels: labels,
      NetworkDisabled: false,
      HostConfig: {
        NetworkMode: "none", // egress, when granted, is a Unix socket to the proxy: never a network interface
        Init: true,
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        Privileged: false,
        PidsLimit: pids,
        Memory: memoryMb * 1024 * 1024,
        MemorySwap: memoryMb * 1024 * 1024,
        NanoCpus: Math.round(cpus * 1e9),
        CpuShares: policy.global.sandboxCpuShares,
        ShmSize: policy.profiles[profile]!.shmMb * 1024 * 1024,
        Tmpfs: { "/tmp": "rw,nosuid,nodev,size=256m" },
        Mounts: mounts,
        RestartPolicy: { Name: "no" },
        AutoRemove: false,
        LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
        ...(this.#c.runtime ? { Runtime: this.#c.runtime } : {}),
      },
    };
    const created = await this.#c.docker.createContainer(`${this.#c.project}-sbx-${id}`, spec);
    try {
      await this.#c.docker.startContainer(created.Id);
    } catch (error) {
      await this.#c.docker.removeContainer(created.Id);
      throw error;
    }
    const session: Session = {
      id, containerId: created.Id, tenantId, agentId, workspace, volume, profile, network, purpose, egressScope, memoryMb, cpus, pids,
      createdAt: now, expiresAt, lastUsedAt: now, busy: 0, overQuota: false, recovered: false,
    };
    this.#sessions.set(id, session);
    await this.audit({ event: "session.created", session: id, tenant: tenantId, agent: agentId, workspace, profile, network, memoryMb, cpus, pids, ttl,
      ...(egressScope ? { egressScope } : {}) });
    await this.#recoverProcesses(session, limits).catch((error) =>
      this.#log("process recovery failed", { session: id, error: String(error) }));
    return this.#view(session);
  }

  #view(s: Session) {
    return {
      sessionId: s.id, tenantId: s.tenantId, agentId: s.agentId, workspace: s.workspace, profile: s.profile, network: s.network,
      ...(s.purpose ? { purpose: s.purpose } : {}),
      ...(s.egressScope ? { egressScope: s.egressScope } : {}),
      limits: { memoryMb: s.memoryMb, cpus: s.cpus, pids: s.pids }, createdAt: new Date(s.createdAt).toISOString(),
      expiresAt: new Date(s.expiresAt).toISOString(), lastUsedAt: new Date(s.lastUsedAt).toISOString(),
      busy: s.busy > 0, overQuota: s.overQuota, recovered: s.recovered,
    };
  }

  listSessions(tenantId: string) {
    return [...this.#sessions.values()].filter((s) => s.tenantId === tenantId).map((s) => this.#view(s));
  }
  getSession(id: unknown, tenantId: string) { return this.#view(this.#session(id, tenantId)); }

  async closeSession(id: unknown, tenantId: string) {
    const s = this.#session(id, tenantId);
    await this.#destroy(s, "closed");
    return { closed: true };
  }

  /** Validates env and resolves named tool secrets against the tenant's policy. */
  async #environment(body: Record<string, unknown>, limits: Limits, session?: Session) {
    const env: string[] = [];
    for (const [k, v] of Object.entries((body.env ?? {}) as Record<string, unknown>)) {
      if (!ENV_NAME.test(k) || typeof v !== "string" || v.length > 8192) throw bad(`env ${k} is invalid`);
      env.push(`${k}=${v}`);
    }
    if (env.length > 64) throw bad("at most 64 env entries");
    const requested = body.secrets === undefined ? [] : (Array.isArray(body.secrets) ? body.secrets : null);
    if (!requested || !requested.every((n) => typeof n === "string" && SECRET_NAME.test(n))) throw bad("secrets must be a list of NAMEs");
    if (body.agentSecret !== undefined) {
      const name = body.agentSecret;
      if (requested.length || typeof name !== "string" || !SECRET_NAME.test(name)) throw bad("Invalid scoped provider secret");
      if (!session || !hermesScope(session) || !limits.profiles.includes(session.profile) || !limits.network.includes(session.network)) {
        throw denied("Scoped provider secrets require an eligible Hermes model session");
      }
      const value = await this.#readSecret(name, [session.tenantId, session.agentId]);
      return { env, secrets: [{ name, value }] };
    }
    return { env, secrets: await this.#secretValues(requested as string[], limits) };
  }

  async #readSecret(name: string, scope: string[] = []) {
    if (!this.#c.secretsDir) throw new HttpError(503, "SECRETS_UNAVAILABLE", "No tool secrets are configured");
    const value = (await readFile(posix.join(this.#c.secretsDir, ...scope, name), "utf8").catch(() => "")).trim();
    if (!value) throw new HttpError(503, "SECRETS_UNAVAILABLE", `secret ${name} is not installed`);
    return value;
  }

  async #secretValues(names: string[], limits: Limits) {
    const secrets: { name: string; value: string }[] = [];
    for (const name of new Set(names)) {
      if (!limits.secrets.includes(name)) throw denied(`secret ${name} is not permitted for this tenant`);
      secrets.push({ name, value: await this.#readSecret(name) });
    }
    return secrets;
  }

  /**
   * Run a command. With onChunk, output is also delivered (redacted) while it runs;
   * the returned result is the same either way.
   */
  async exec(id: unknown, body: Record<string, unknown>, onChunk?: (stream: "stdout" | "stderr", text: string) => void, signal?: AbortSignal) {
    const tenantId = uuid(body.tenantId, "tenantId");
    const s = this.#session(id, tenantId);
    const limits = limitsFor(this.#c.policy(), tenantId);
    if (!Array.isArray(body.argv) || body.argv.length === 0 || body.argv.length > 256
      || !body.argv.every((a) => typeof a === "string" && a.length <= 65_536 && !a.includes("\0"))) {
      throw bad("argv must be 1-256 strings");
    }
    const argv = body.argv as string[];
    if (s.overQuota && argv[0] !== "rm") throw new HttpError(507, "WORKSPACE_QUOTA", `workspace exceeds ${limits.maxWorkspaceMb} MB; only rm is allowed`);
    const timeoutMs = int(body.timeoutMs, "timeoutMs", Math.min(60_000, limits.maxTimeoutMs), 1000, limits.maxTimeoutMs);
    const maxOutputBytes = int(body.maxOutputBytes, "maxOutputBytes", Math.min(262_144, limits.maxOutputBytes), 1024, limits.maxOutputBytes);
    const cwd = body.cwd === undefined ? "/workspace" : workspacePath(body.cwd);
    const { env, secrets } = await this.#environment(body, limits, s);
    for (const { name, value } of secrets) env.push(`${name}=${value}`);
    const redact = redactor(secrets);

    const auditId = randomBytes(8).toString("hex");
    const started = Date.now();
    s.busy++;
    s.lastUsedAt = started;
    let result: { exitCode: number | null; timedOut: boolean; terminated: boolean; stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean; bytes: number };
    const live = onChunk ? { stdout: new StreamRedactor(secrets), stderr: new StreamRedactor(secrets) } : null;
    try {
      // The in-container `timeout` is the primary stop; the broker's deadline is the backstop.
      const seconds = Math.ceil(timeoutMs / 1000);
      const out = await this.#c.docker.exec(s.containerId, {
        cmd: ["timeout", "-s", "KILL", `${seconds}s`, ...argv], env, workdir: cwd, user: this.#c.sandboxUser,
        maxBytes: maxOutputBytes, timeoutMs: timeoutMs + 15_000, signal,
        onChunk: live ? (stream, chunk) => {
          const name = stream === 2 ? "stderr" : "stdout";
          const text = live[name].push(chunk.toString("utf8"));
          if (text) onChunk!(name, text);
        } : undefined,
      });
      if (live) for (const name of ["stdout", "stderr"] as const) { const rest = live[name].end(); if (rest) onChunk!(name, rest); }
      result = {
        exitCode: out.exitCode, timedOut: out.exitCode === 137 && Date.now() - started >= seconds * 1000 - 250, terminated: false,
        stdout: redact(out.stdout.toString()), stderr: redact(out.stderr.toString()),
        stdoutTruncated: out.stdout.truncated, stderrTruncated: out.stderr.truncated, bytes: out.stdout.total + out.stderr.total,
      };
    } catch (error) {
      if (!(error instanceof ExecDeadline)) throw error;
      // A deadline (or a streaming client that went away) may leave the command running:
      // the only safe stop is removing the sandbox. The workspace persists.
      await this.#destroy(s, signal?.aborted ? "streaming client disconnected" : "exec deadline exceeded");
      result = { exitCode: null, timedOut: !signal?.aborted, terminated: true, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, bytes: 0 };
    } finally {
      s.busy--;
      s.lastUsedAt = Date.now();
    }
    const durationMs = Date.now() - started;
    if (!result.terminated) s.overQuota = (await this.#workspaceMb(s)) > limits.maxWorkspaceMb;
    await this.audit({
      event: "exec", auditId, session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, streamed: Boolean(onChunk),
      argv: argv.map((a) => a.slice(0, 512)).slice(0, 32), argvSha256: createHash("sha256").update(JSON.stringify(argv)).digest("hex"),
      cwd, secrets: secrets.map((x) => x.name), exitCode: result.exitCode, timedOut: result.timedOut, terminated: result.terminated,
      durationMs, bytes: result.bytes, overQuota: s.overQuota,
    });
    const { bytes: _bytes, ...visible } = result;
    return { auditId, sessionId: s.id, durationMs, overQuota: s.overQuota, ...visible };
  }

  // ------------------------------------------------------ managed processes (agentd)

  /** One request to the sandbox's agentd supervisor. */
  async #agentd(s: Session, req: Record<string, unknown>, opts: { timeoutMs?: number; secrets?: unknown } = {}) {
    const env = opts.secrets === undefined ? [] : [`AVRAXE_CTL_SECRETS=${Buffer.from(JSON.stringify(opts.secrets)).toString("base64")}`];
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const out = await this.#c.docker.exec(s.containerId, {
      cmd: ["python3", AGENTD, "ctl", Buffer.from(JSON.stringify(req)).toString("base64")], env, workdir: "/workspace",
      user: this.#c.sandboxUser, maxBytes: 4 * 1024 * 1024, timeoutMs: timeoutMs + 15_000,
    }).catch((e) => { throw e instanceof ExecDeadline ? new HttpError(504, "TIMEOUT", "process supervisor did not answer in time") : e; });
    let reply: { ok?: boolean; result?: Record<string, unknown>; code?: string; error?: string };
    try { reply = JSON.parse(out.stdout.toString()); }
    catch { throw new HttpError(503, "PROCESSES_UNAVAILABLE", "this sandbox has no process supervisor (rebuild the profile image)"); }
    if (reply.ok) return reply.result ?? {};
    const status = { NOT_FOUND: 404, BAD_REQUEST: 400, CONFLICT: 409, TIMEOUT: 504, UNAVAILABLE: 503 }[reply.code ?? ""] ?? 502;
    const code = { NOT_FOUND: "PROCESS_NOT_FOUND", UNAVAILABLE: "PROCESSES_UNAVAILABLE" }[reply.code ?? ""] ?? reply.code ?? "RUNTIME_ERROR";
    throw new HttpError(status, code, reply.error ?? "process supervisor error");
  }

  /** A new sandbox on a workspace restarts its registered processes; give back the secrets they need. */
  async #recoverProcesses(s: Session, limits: Limits) {
    const listed = await this.#agentd(s, { op: "list" }).catch(() => null);
    const waiting = ((listed?.processes ?? []) as ProcessStatus[]).filter((p) => p.state === "waiting-secrets");
    if (!waiting.length) return { recovered: [] as string[], skipped: [] as string[] };
    const secrets: Record<string, Record<string, string>> = {};
    const skipped: string[] = [];
    for (const p of waiting) {
      try {
        secrets[p.name] = Object.fromEntries((await this.#secretValues(p.secrets, limits)).map((x) => [x.name, x.value]));
      } catch { skipped.push(p.name); }   // a secret no longer granted: the process stays stopped
    }
    const r = Object.keys(secrets).length ? await this.#agentd(s, { op: "recover" }, { secrets }) : { started: [] };
    const recovered = (r.started ?? []) as string[];
    await this.audit({ event: "process.recovered", session: s.id, tenant: s.tenantId, agent: s.agentId, workspace: s.workspace, recovered, skipped });
    return { recovered, skipped };
  }

  #processView(p: ProcessStatus) {
    return { name: p.name, kind: p.kind, state: p.state, pid: p.pid, exitCode: p.exitCode, restarts: p.restarts, startedAt: p.startedAt,
      restart: p.restart, argv: p.argv, secrets: p.secrets, logBytes: p.logBytes };
  }

  async listProcesses(id: unknown, tenantId: string) {
    const s = this.#session(id, tenantId);
    s.lastUsedAt = Date.now();
    let r = await this.#agentd(s, { op: "list" });
    if (((r.processes ?? []) as ProcessStatus[]).some((p) => p.state === "waiting-secrets")) {
      await this.#recoverProcesses(s, limitsFor(this.#c.policy(), tenantId));
      r = await this.#agentd(s, { op: "list" });
    }
    return { sessionId: s.id, supervising: r.supervising !== false, processes: ((r.processes ?? []) as ProcessStatus[]).map((p) => this.#processView(p)) };
  }

  async startProcess(id: unknown, body: Record<string, unknown>) {
    const tenantId = uuid(body.tenantId, "tenantId");
    const s = this.#session(id, tenantId);
    const limits = limitsFor(this.#c.policy(), tenantId);
    if (s.overQuota) throw new HttpError(507, "WORKSPACE_QUOTA", `workspace exceeds ${limits.maxWorkspaceMb} MB`);
    const name = str(body.name, "name", 40);
    if (!PROCESS_NAME.test(name)) throw bad("name must be lowercase letters, digits and dashes");
    if (!Array.isArray(body.argv) || body.argv.length === 0 || body.argv.length > 256
      || !body.argv.every((a) => typeof a === "string" && a.length <= 65_536 && !a.includes("\0"))) throw bad("argv must be 1-256 strings");
    const kind = body.kind ?? "process";
    if (kind !== "process" && kind !== "mcp") throw bad("kind must be process or mcp");
    const restart = body.restart ?? "on-failure";
    if (!["never", "on-failure", "always"].includes(restart as string)) throw bad("restart must be never, on-failure or always");
    const maxRestarts = int(body.maxRestarts, "maxRestarts", 10, 0, 1000);
    const cwd = body.cwd === undefined ? "/workspace" : workspacePath(body.cwd);
    const { env, secrets } = await this.#environment(body, limits);
    const spec = {
      op: "start", name, argv: body.argv, cwd, kind, restart, maxRestarts, stdin: body.stdin === true,
      env: Object.fromEntries(env.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])),
      secrets: secrets.map((x) => x.name), maxProcesses: limits.maxProcesses,
    };
    s.lastUsedAt = Date.now();
    const r = await this.#agentd(s, spec, { secrets: Object.fromEntries(secrets.map((x) => [x.name, x.value])) });
    await this.audit({ event: "process.started", session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, name, kind, restart,
      argv: (body.argv as string[]).map((a) => a.slice(0, 512)).slice(0, 32), secrets: spec.secrets });
    return { sessionId: s.id, ...this.#processView(r as unknown as ProcessStatus) };
  }

  async processAction(id: unknown, name: string, action: "status" | "stop" | "restart" | "remove", tenantId: string) {
    const s = this.#session(id, tenantId);
    if (!PROCESS_NAME.test(name)) throw bad("invalid process name");
    s.lastUsedAt = Date.now();
    const req = action === "remove" ? { op: "stop", name, remove: true } : { op: action, name };
    if (action === "restart") {
      // Secret values are not kept by agentd beyond the process; supply them again.
      const status = await this.#agentd(s, { op: "status", name }) as unknown as ProcessStatus;
      const values = await this.#secretValues(status.secrets, limitsFor(this.#c.policy(), tenantId));
      await this.#agentd(s, { op: "stop", name });
      const r = await this.#agentd(s, { op: "start", name, argv: status.argv, restart: status.restart, kind: status.kind,
        ...(await this.#specOf(s, name)), secrets: status.secrets }, { secrets: Object.fromEntries(values.map((x) => [x.name, x.value])) });
      await this.audit({ event: "process.restarted", session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, name });
      return this.#processView(r as unknown as ProcessStatus);
    }
    const r = await this.#agentd(s, req, { timeoutMs: 30_000 });
    if (action !== "status") await this.audit({ event: `process.${action === "remove" ? "removed" : "stopped"}`, session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, name });
    return this.#processView(r as unknown as ProcessStatus);
  }

  /** The stored spec's cwd/env/stdin/maxRestarts (status does not carry them). */
  async #specOf(s: Session, name: string) {
    const out = await this.#c.docker.exec(s.containerId, {
      cmd: ["cat", `${PROCS}/${name}/spec.json`], env: [], workdir: "/workspace", user: this.#c.sandboxUser, maxBytes: 1 << 20, timeoutMs: 10_000,
    });
    try {
      const spec = JSON.parse(out.stdout.toString()) as Record<string, unknown>;
      return { cwd: spec.cwd, env: spec.env ?? {}, stdin: spec.stdin === true, maxRestarts: spec.maxRestarts ?? 10 };
    } catch { return {}; }
  }

  async processStdin(id: unknown, name: string, body: Record<string, unknown>) {
    const tenantId = uuid(body.tenantId, "tenantId");
    const s = this.#session(id, tenantId);
    if (!PROCESS_NAME.test(name)) throw bad("invalid process name");
    const data = typeof body.data === "string" ? Buffer.from(body.data, "utf8")
      : typeof body.dataBase64 === "string" ? Buffer.from(body.dataBase64, "base64") : null;
    if (!data || data.length > 1 << 20) throw bad("data or dataBase64 (at most 1 MB) is required");
    s.lastUsedAt = Date.now();
    await this.#agentd(s, { op: "stdin", name, dataBase64: data.toString("base64") });
    await this.audit({ event: "process.stdin", session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, name, bytes: data.length });
    return { written: data.length };
  }

  /** One JSON-RPC message to an MCP stdio server; requests wait for their response. */
  async mcp(id: unknown, name: string, body: Record<string, unknown>) {
    const tenantId = uuid(body.tenantId, "tenantId");
    const s = this.#session(id, tenantId);
    if (!PROCESS_NAME.test(name)) throw bad("invalid process name");
    const message = body.message as Record<string, unknown> | undefined;
    if (typeof message !== "object" || message === null || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      throw bad("message must be a JSON-RPC 2.0 request or notification");
    }
    const timeoutMs = int(body.timeoutMs, "timeoutMs", 30_000, 1000, 300_000);
    s.busy++;
    s.lastUsedAt = Date.now();
    const started = Date.now();
    try {
      const r = await this.#agentd(s, { op: "mcp", name, message, timeoutMs }, { timeoutMs });
      const status = await this.#agentd(s, { op: "status", name }).catch(() => null) as ProcessStatus | null;
      const redact = redactor(status ? await this.#secretValues(status.secrets, limitsFor(this.#c.policy(), tenantId)).catch(() => []) : []);
      await this.audit({ event: "mcp", session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, name,
        method: message.method, tool: (message.params as Record<string, unknown> | undefined)?.name, durationMs: Date.now() - started });
      return JSON.parse(redact(JSON.stringify(r))) as Record<string, unknown>;
    } finally {
      s.busy--;
      s.lastUsedAt = Date.now();
    }
  }

  /**
   * A process log from a byte offset. With waitMs, follows the log until the process
   * ends or waitMs passes, delivering chunks through onChunk. Secrets the process was
   * given are redacted.
   */
  async processLogs(id: unknown, name: string, tenantId: string, q: { stream: string; offset: number; waitMs: number; maxBytes: number },
    onChunk?: (text: string) => void, signal?: AbortSignal) {
    const s = this.#session(id, tenantId);
    if (!PROCESS_NAME.test(name)) throw bad("invalid process name");
    if (q.stream !== "stdout" && q.stream !== "stderr") throw bad("stream must be stdout or stderr");
    const status = await this.#agentd(s, { op: "status", name }) as unknown as ProcessStatus;
    const secrets = await this.#secretValues(status.secrets, limitsFor(this.#c.policy(), tenantId)).catch(() => []);
    const live = new StreamRedactor(secrets);
    s.lastUsedAt = Date.now();
    if (q.waitMs > 0) s.busy++;
    let text = "";
    let bytes = 0;
    try {
      const out = await this.#c.docker.exec(s.containerId, {
        cmd: q.waitMs > 0 ? ["python3", AGENTD, "follow", name, q.stream, String(q.offset), String(Math.ceil(q.waitMs / 1000))]
          : ["sh", "-c", 'tail -c +"$1" "$2" | head -c "$3"', "sh", String(q.offset + 1), `${PROCS}/${name}/${q.stream}.log`, String(q.maxBytes)],
        env: [], workdir: "/workspace", user: this.#c.sandboxUser, maxBytes: q.maxBytes, timeoutMs: q.waitMs + 20_000, signal,
        onChunk: onChunk ? (_stream, chunk) => { const t = live.push(chunk.toString("utf8")); if (t) onChunk(t); } : undefined,
      });
      bytes = out.stdout.total;
      if (onChunk) { const rest = live.end(); if (rest) onChunk(rest); }
      else text = redactor(secrets)(out.stdout.toString());
    } catch (error) {
      if (!(error instanceof ExecDeadline) || !signal?.aborted) throw error;
    } finally {
      if (q.waitMs > 0) s.busy--;
      s.lastUsedAt = Date.now();
    }
    return { name, stream: q.stream, offset: q.offset, nextOffset: q.offset + bytes, text };
  }

  async #workspaceMb(s: Session): Promise<number> {
    const out = await this.#c.docker.exec(s.containerId, {
      cmd: ["du", "-sm", "/workspace"], env: [], workdir: "/workspace", user: this.#c.sandboxUser, maxBytes: 256, timeoutMs: 20_000,
    }).catch(() => null);
    return Number(out?.stdout.toString().split(/\s+/)[0] ?? 0) || 0;
  }

  async writeFile(id: unknown, body: Record<string, unknown>) {
    const tenantId = uuid(body.tenantId, "tenantId");
    const s = this.#session(id, tenantId);
    const limits = limitsFor(this.#c.policy(), tenantId);
    if (s.overQuota) throw new HttpError(507, "WORKSPACE_QUOTA", `workspace exceeds ${limits.maxWorkspaceMb} MB`);
    const path = workspacePath(body.path);
    if (path === "/workspace") throw bad("path must name a file");
    if (typeof body.contentBase64 !== "string") throw bad("contentBase64 is required");
    const content = Buffer.from(body.contentBase64, "base64");
    if (content.length > limits.maxFileBytes) throw new HttpError(413, "FILE_TOO_LARGE", `file exceeds ${limits.maxFileBytes} bytes`);
    const mode = int(body.mode, "mode", 0o644, 0, 0o777) & 0o777;
    const [uid, gid] = this.#c.sandboxUser.split(":").map(Number);
    s.lastUsedAt = Date.now();
    await this.#c.docker.putArchive(s.containerId, posix.dirname(path), tarSingleFile(posix.basename(path), content, { mode, uid, gid }))
      .catch((e) => { throw e instanceof DockerError && e.status === 404 ? bad("parent directory does not exist") : e; });
    await this.audit({ event: "file.write", session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, path, bytes: content.length,
      sha256: createHash("sha256").update(content).digest("hex") });
    return { path, bytes: content.length };
  }

  async readFile(id: unknown, tenantId: string, pathValue: unknown) {
    const s = this.#session(id, tenantId);
    const limits = limitsFor(this.#c.policy(), tenantId);
    const path = workspacePath(pathValue);
    s.lastUsedAt = Date.now();
    const tar = await this.#c.docker.getArchive(s.containerId, path)
      .catch((e) => { throw e instanceof DockerError && e.status === 404 ? new HttpError(404, "NOT_FOUND", "No such file") : e; });
    let file;
    try { file = untarFirstFile(tar, limits.maxFileBytes); } catch (e) { throw bad(e instanceof Error ? e.message : "unreadable file"); }
    await this.audit({ event: "file.read", session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace, path, bytes: file.size });
    return { path, bytes: file.size, contentBase64: file.content.toString("base64") };
  }

  async audit(entry: Record<string, unknown>) {
    const record = { time: new Date().toISOString(), ...entry };
    this.#log("audit", record);
    if (!this.#c.auditDir) return;
    await mkdir(this.#c.auditDir, { recursive: true });
    await appendFile(posix.join(this.#c.auditDir, `sandbox-${record.time.slice(0, 10)}.jsonl`), JSON.stringify(record) + "\n", { mode: 0o600 });
  }

  async #pruneAudit() {
    if (!this.#c.auditDir) return;
    const cutoff = new Date(Date.now() - this.#c.auditRetentionDays * 86_400_000).toISOString().slice(0, 10);
    for (const f of await readdir(this.#c.auditDir)) {
      const day = /^(?:sandbox|egress)-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1];
      if (day && day < cutoff) await unlink(posix.join(this.#c.auditDir, f));
    }
  }

  // ---------------------------------------------------------------- HTTP

  server(): Server {
    const tokenHash = createHash("sha256").update(this.#c.token).digest();
    const authorized = (req: IncomingMessage) => {
      const presented = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      return timingSafeEqual(createHash("sha256").update(presented).digest(), tokenHash);
    };
    const send = (res: ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    /** Newline-delimited JSON events; the signal fires when the client goes away. */
    const ndjson = (res: ServerResponse) => {
      const controller = new AbortController();
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      res.on("close", () => { if (!res.writableEnded) controller.abort(); });
      return {
        signal: controller.signal,
        write: (event: unknown) => { if (!res.writableEnded) res.write(JSON.stringify(event) + "\n"); },
        end: (event: unknown) => { if (!res.writableEnded) res.end(JSON.stringify(event) + "\n"); },
      };
    };
    const readJson = async (req: IncomingMessage) => {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY) throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request too large");
        chunks.push(chunk);
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
        return parsed as Record<string, unknown>;
      } catch { throw bad("body must be a JSON object"); }
    };
    return createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://broker");
      const method = req.method ?? "GET";
      const parts = url.pathname.split("/").filter(Boolean);
      (async () => {
        if (method === "GET" && url.pathname === "/healthz") {
          const h = await this.health();
          return send(res, h.ok ? 200 : 503, { ok: h.ok });
        }
        if (!authorized(req)) throw new HttpError(401, "UNAUTHORIZED", "Missing or invalid broker token");
        if (parts[0] !== "v1") throw new HttpError(404, "NOT_FOUND", "Route not found");
        const tenantParam = () => uuid(url.searchParams.get("tenantId"), "tenantId");
        if (method === "GET" && parts[1] === "health" && parts.length === 2) return send(res, 200, await this.health());
        if (method === "GET" && parts[1] === "profiles" && parts.length === 2) {
          const h = await this.health();
          const t = url.searchParams.get("tenantId");
          const allowed = t ? limitsFor(this.#c.policy(), uuid(t, "tenantId")) : null;
          return send(res, 200, h.profiles.map((p) => ({ ...p, permitted: allowed ? allowed.profiles.includes(p.id) : undefined })));
        }
        if (parts[1] === "sessions") {
          if (parts.length === 2 && method === "POST") return send(res, 201, await this.createSession(await readJson(req)));
          if (parts.length === 2 && method === "GET") return send(res, 200, this.listSessions(tenantParam()));
          if (parts.length === 3 && method === "GET") return send(res, 200, this.getSession(parts[2], tenantParam()));
          if (parts.length === 3 && method === "DELETE") return send(res, 200, await this.closeSession(parts[2], tenantParam()));
          if (parts.length === 4 && parts[3] === "exec" && method === "POST") return send(res, 200, await this.exec(parts[2], await readJson(req)));
          if (parts.length === 4 && parts[3] === "files" && method === "PUT") return send(res, 200, await this.writeFile(parts[2], await readJson(req)));
          if (parts.length === 4 && parts[3] === "files" && method === "GET") return send(res, 200, await this.readFile(parts[2], tenantParam(), url.searchParams.get("path")));
          if (parts.length === 5 && parts[3] === "exec" && parts[4] === "stream" && method === "POST") {
            const body = await readJson(req);
            const stream = ndjson(res);
            const result = await this.exec(parts[2], body, (name, data) => stream.write({ type: "output", stream: name, data }), stream.signal);
            return stream.end({ type: "exit", ...result, stdout: undefined, stderr: undefined });
          }
          if (parts[3] === "processes") {
            const name = parts[4];
            if (parts.length === 4 && method === "GET") return send(res, 200, await this.listProcesses(parts[2], tenantParam()));
            if (parts.length === 4 && method === "POST") return send(res, 201, await this.startProcess(parts[2], await readJson(req)));
            if (parts.length === 5 && method === "GET") return send(res, 200, await this.processAction(parts[2], name!, "status", tenantParam()));
            if (parts.length === 5 && method === "DELETE") {
              return send(res, 200, await this.processAction(parts[2], name!, url.searchParams.get("remove") === "true" ? "remove" : "stop", tenantParam()));
            }
            if (parts.length === 6 && method === "POST" && parts[5] === "restart") return send(res, 200, await this.processAction(parts[2], name!, "restart", uuid((await readJson(req)).tenantId, "tenantId")));
            if (parts.length === 6 && method === "POST" && parts[5] === "stdin") return send(res, 200, await this.processStdin(parts[2], name!, await readJson(req)));
            if (parts.length === 6 && method === "POST" && parts[5] === "mcp") return send(res, 200, await this.mcp(parts[2], name!, await readJson(req)));
            if (parts.length === 6 && method === "GET" && parts[5] === "logs") {
              const q = {
                stream: url.searchParams.get("stream") ?? "stdout",
                offset: int(Number(url.searchParams.get("offset") ?? 0), "offset", 0, 0, Number.MAX_SAFE_INTEGER),
                waitMs: int(Number(url.searchParams.get("waitMs") ?? 0), "waitMs", 0, 0, 600_000),
                maxBytes: int(Number(url.searchParams.get("maxBytes") ?? 262_144), "maxBytes", 262_144, 1, 16_777_216),
              };
              if (q.waitMs === 0) return send(res, 200, await this.processLogs(parts[2], name!, tenantParam(), q));
              const stream = ndjson(res);
              const r = await this.processLogs(parts[2], name!, tenantParam(), q, (data) => stream.write({ type: "output", stream: q.stream, data }), stream.signal);
              return stream.end({ type: "end", ...r, text: undefined });
            }
          }
        }
        if (method === "GET" && parts[1] === "limits" && parts.length === 2) return send(res, 200, limitsFor(this.#c.policy(), tenantParam()));
        throw new HttpError(404, "NOT_FOUND", "Route not found");
      })().catch(async (error: unknown) => {
        if (res.headersSent) {
          const e = error instanceof HttpError ? { error: error.message, code: error.code } : { error: "Sandbox runtime error", code: "RUNTIME_ERROR" };
          return void res.end(JSON.stringify({ type: "error", ...e }) + "\n");
        }
        if (error instanceof HttpError) {
          if (error.status === 403) await this.audit({ event: "denied", path: url.pathname, reason: error.message }).catch(() => undefined);
          return send(res, error.status, { error: error.message, code: error.code });
        }
        if (error instanceof DockerError) {
          this.#log("docker error", { status: error.status, error: error.message });
          return send(res, 502, { error: "Sandbox runtime error", code: "RUNTIME_ERROR" });
        }
        this.#log("broker request failed", { error: error instanceof Error ? error.stack : String(error) });
        send(res, 500, { error: "Internal error", code: "INTERNAL" });
      });
    });
  }
}

export type { Limits };
