import { createHmac, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { posix } from "node:path";
import { Docker, DockerError, ExecDeadline } from "./docker.ts";
import { limitsFor, type Limits, type Network, type Policy } from "./policy.ts";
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

export const egressPassword = (key: Buffer, sessionId: string) => createHmac("sha256", key).update("egress:" + sessionId).digest("hex");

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
    if (network === "egress" && !(this.#c.egressVolume && this.#c.egressKey)) throw new HttpError(503, "EGRESS_UNAVAILABLE", "The egress proxy is not configured");
    const memoryMb = int(body.memoryMb, "memoryMb", Math.min(512, limits.maxMemoryMb), 64, limits.maxMemoryMb);
    const cpus = num(body.cpus, "cpus", Math.min(1, limits.maxCpus), 0.1, limits.maxCpus);
    const pids = int(body.pids, "pids", Math.min(256, limits.maxPids), 16, limits.maxPids);
    const ttl = int(body.ttlSeconds, "ttlSeconds", Math.min(3600, policy.global.maxTtlSeconds), 60, policy.global.maxTtlSeconds);

    const mine = [...this.#sessions.values()].filter((s) => s.tenantId === tenantId);
    if (body.reuse === true) {
      const existing = mine.find((s) => s.agentId === agentId && s.workspace === workspace && s.profile === profile && s.network === network);
      if (existing) {
        existing.lastUsedAt = Date.now();
        return this.#view(existing);
      }
    }
    if (mine.length >= limits.maxSessions) throw new HttpError(429, "QUOTA_EXCEEDED", `tenant session limit ${limits.maxSessions} reached`);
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
      const proxy = `http://${id}:${egressPassword(this.#c.egressKey!, id)}@127.0.0.1:3128`;
      env.push(`HTTP_PROXY=${proxy}`, `HTTPS_PROXY=${proxy}`, `http_proxy=${proxy}`, `https_proxy=${proxy}`, "NO_PROXY=localhost,127.0.0.1");
      mounts.push({ Type: "volume", Source: this.#c.egressVolume, Target: "/run/egress", ReadOnly: true });
    }
    const labels: Record<string, string> = {
      [LABEL]: "1", [`${LABEL}.project`]: this.#c.project, [`${LABEL}.session`]: id, [`${LABEL}.tenant`]: tenantId,
      [`${LABEL}.agent`]: agentId, [`${LABEL}.workspace`]: workspace, [`${LABEL}.volume`]: volume, [`${LABEL}.profile`]: profile,
      [`${LABEL}.network`]: network, [`${LABEL}.expires`]: String(Math.floor(expiresAt / 1000)),
      [`${LABEL}.limits`]: JSON.stringify({ memoryMb, cpus, pids }),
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
      id, containerId: created.Id, tenantId, agentId, workspace, volume, profile, network, memoryMb, cpus, pids,
      createdAt: now, expiresAt, lastUsedAt: now, busy: 0, overQuota: false, recovered: false,
    };
    this.#sessions.set(id, session);
    await this.audit({ event: "session.created", session: id, tenant: tenantId, agent: agentId, workspace, profile, network, memoryMb, cpus, pids, ttl });
    return this.#view(session);
  }

  #view(s: Session) {
    return {
      sessionId: s.id, tenantId: s.tenantId, agentId: s.agentId, workspace: s.workspace, profile: s.profile, network: s.network,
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

  async exec(id: unknown, body: Record<string, unknown>) {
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
    const env: string[] = [];
    for (const [k, v] of Object.entries((body.env ?? {}) as Record<string, unknown>)) {
      if (!ENV_NAME.test(k) || typeof v !== "string" || v.length > 8192) throw bad(`env ${k} is invalid`);
      env.push(`${k}=${v}`);
    }
    if (env.length > 64) throw bad("at most 64 env entries");
    const requested = body.secrets === undefined ? [] : (Array.isArray(body.secrets) ? body.secrets : null);
    if (!requested || !requested.every((n) => typeof n === "string" && SECRET_NAME.test(n))) throw bad("secrets must be a list of NAMEs");
    const secrets: { name: string; value: string }[] = [];
    for (const name of new Set(requested as string[])) {
      if (!limits.secrets.includes(name)) throw denied(`secret ${name} is not permitted for this tenant`);
      if (!this.#c.secretsDir) throw new HttpError(503, "SECRETS_UNAVAILABLE", "No tool secrets are configured");
      const value = (await readFile(posix.join(this.#c.secretsDir, name), "utf8").catch(() => "")).trim();
      if (!value) throw new HttpError(503, "SECRETS_UNAVAILABLE", `secret ${name} is not installed`);
      secrets.push({ name, value });
      env.push(`${name}=${value}`);
    }

    const auditId = randomBytes(8).toString("hex");
    const started = Date.now();
    s.busy++;
    s.lastUsedAt = started;
    let result: { exitCode: number | null; timedOut: boolean; terminated: boolean; stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean; bytes: number };
    try {
      // The in-container `timeout` is the primary stop; the broker's deadline is the backstop.
      const seconds = Math.ceil(timeoutMs / 1000);
      const out = await this.#c.docker.exec(s.containerId, {
        cmd: ["timeout", "-s", "KILL", `${seconds}s`, ...argv], env, workdir: cwd, user: this.#c.sandboxUser,
        maxBytes: maxOutputBytes, timeoutMs: timeoutMs + 15_000,
      });
      const redact = (text: string) => secrets.reduce((t, { name, value }) => (value.length >= 4 ? t.split(value).join(`[REDACTED:${name}]`) : t), text);
      result = {
        exitCode: out.exitCode, timedOut: out.exitCode === 137 && Date.now() - started >= seconds * 1000 - 250, terminated: false,
        stdout: redact(out.stdout.toString()), stderr: redact(out.stderr.toString()),
        stdoutTruncated: out.stdout.truncated, stderrTruncated: out.stderr.truncated, bytes: out.stdout.total + out.stderr.total,
      };
    } catch (error) {
      if (!(error instanceof ExecDeadline)) throw error;
      await this.#destroy(s, "exec deadline exceeded");
      result = { exitCode: null, timedOut: true, terminated: true, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, bytes: 0 };
    } finally {
      s.busy--;
      s.lastUsedAt = Date.now();
    }
    const durationMs = Date.now() - started;
    if (!result.terminated) s.overQuota = (await this.#workspaceMb(s)) > limits.maxWorkspaceMb;
    await this.audit({
      event: "exec", auditId, session: s.id, tenant: tenantId, agent: s.agentId, workspace: s.workspace,
      argv: argv.map((a) => a.slice(0, 512)).slice(0, 32), argvSha256: createHash("sha256").update(JSON.stringify(argv)).digest("hex"),
      cwd, secrets: secrets.map((x) => x.name), exitCode: result.exitCode, timedOut: result.timedOut, terminated: result.terminated,
      durationMs, bytes: result.bytes, overQuota: s.overQuota,
    });
    const { bytes: _bytes, ...visible } = result;
    return { auditId, sessionId: s.id, durationMs, overQuota: s.overQuota, ...visible };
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
        }
        if (method === "GET" && parts[1] === "limits" && parts.length === 2) return send(res, 200, limitsFor(this.#c.policy(), tenantParam()));
        throw new HttpError(404, "NOT_FOUND", "Route not found");
      })().catch(async (error: unknown) => {
        if (res.headersSent) return void res.end();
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
