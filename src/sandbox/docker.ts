import { request } from "node:http";

/**
 * Minimal Docker Engine API client over the local Unix socket. Only the calls
 * the sandbox broker needs; no third-party dependency.
 */
export class DockerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface DockerOptions {
  socketPath?: string;
  apiVersion?: string;
}

export class Docker {
  readonly #socket: string;
  readonly #prefix: string;

  constructor(options: DockerOptions = {}) {
    this.#socket = options.socketPath ?? "/var/run/docker.sock";
    this.#prefix = options.apiVersion ? `/v${options.apiVersion}` : "/v1.43";
  }

  /** Raw request; resolves with status, headers and the full body. */
  raw(method: string, path: string, body?: Buffer | string, headers: Record<string, string> = {}, timeoutMs = 60_000) {
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      const req = request({ socketPath: this.#socket, method, path: this.#prefix + path, headers: { Host: "docker", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`Docker API ${method} ${path} timed out`)));
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  async json<T = unknown>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const res = await this.raw(method, path, payload, payload ? { "Content-Type": "application/json" } : {}, timeoutMs);
    if (res.status >= 400) {
      let message = res.body.toString("utf8");
      try { message = (JSON.parse(message) as { message?: string }).message ?? message; } catch { /* plain text */ }
      throw new DockerError(res.status, message.trim());
    }
    if (res.status === 204 || res.body.length === 0) return undefined as T;
    return JSON.parse(res.body.toString("utf8")) as T;
  }

  ping() { return this.raw("GET", "/_ping", undefined, {}, 5_000).then((r) => r.status === 200); }
  version() { return this.json<{ Version: string; ApiVersion: string }>("GET", "/version"); }
  info() { return this.json<{ Runtimes: Record<string, unknown>; DefaultRuntime: string }>("GET", "/info"); }
  imageExists(image: string) {
    return this.json("GET", `/images/${encodeURIComponent(image)}/json`).then(() => true, (e) => {
      if (e instanceof DockerError && e.status === 404) return false;
      throw e;
    });
  }

  listContainers(labelFilters: string[]) {
    const filters = encodeURIComponent(JSON.stringify({ label: labelFilters }));
    return this.json<{ Id: string; Names: string[]; State: string; Labels: Record<string, string>; Created: number }[]>(
      "GET", `/containers/json?all=true&filters=${filters}`);
  }
  createContainer(name: string, spec: unknown) {
    return this.json<{ Id: string }>("POST", `/containers/create?name=${encodeURIComponent(name)}`, spec);
  }
  startContainer(id: string) { return this.json("POST", `/containers/${id}/start`); }
  inspectContainer(id: string) {
    return this.json<{ Id: string; State: { Status: string; Running: boolean; OOMKilled: boolean }; Config: { Labels: Record<string, string> } }>(
      "GET", `/containers/${id}/json`);
  }
  killContainer(id: string) { return this.json("POST", `/containers/${id}/kill`).catch(ignoreGone); }
  removeContainer(id: string) { return this.json("DELETE", `/containers/${id}?force=true&v=false`).catch(ignoreGone); }

  createVolume(name: string, labels: Record<string, string>) {
    return this.json<{ Name: string }>("POST", "/volumes/create", { Name: name, Labels: labels });
  }
  inspectVolume(name: string) {
    return this.json<{ Name: string; Labels: Record<string, string> | null }>("GET", `/volumes/${encodeURIComponent(name)}`);
  }
  removeVolume(name: string) { return this.json("DELETE", `/volumes/${encodeURIComponent(name)}`).catch(ignoreGone); }

  /**
   * Run a command in a running container and collect its demultiplexed output,
   * keeping at most `maxBytes` of each stream (the rest is counted and dropped).
   */
  /**
   * Run a command in a container. Output is captured (capped at maxBytes per stream);
   * with onChunk it is also delivered as it arrives. signal aborts the attach (the
   * command itself must bound its own runtime, e.g. with `timeout`).
   */
  async exec(id: string, opts: {
    cmd: string[]; env: string[]; workdir: string; user: string; maxBytes: number; timeoutMs: number;
    onChunk?: (stream: 1 | 2, chunk: Buffer) => void; signal?: AbortSignal;
  }) {
    const created = await this.json<{ Id: string }>("POST", `/containers/${id}/exec`, {
      AttachStdout: true, AttachStderr: true, AttachStdin: false, Tty: false,
      Cmd: opts.cmd, Env: opts.env, WorkingDir: opts.workdir, User: opts.user,
    });
    const out = { stdout: new Capped(opts.maxBytes), stderr: new Capped(opts.maxBytes) };
    await new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ Detach: false, Tty: false });
      const req = request({
        socketPath: this.#socket, method: "POST", path: `${this.#prefix}/exec/${created.Id}/start`,
        headers: { Host: "docker", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, (res) => {
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          return reject(new DockerError(res.statusCode ?? 500, "exec start failed"));
        }
        const demux = new Demux((stream, chunk) => {
          (stream === 2 ? out.stderr : out.stdout).push(chunk);
          if (opts.onChunk && (stream === 1 || stream === 2)) opts.onChunk(stream, chunk);
        });
        res.on("data", (c: Buffer) => demux.push(c));
        res.on("end", () => resolve());
        res.on("error", reject);
      });
      req.setTimeout(opts.timeoutMs, () => req.destroy(new ExecDeadline()));
      if (opts.signal) {
        if (opts.signal.aborted) return req.destroy(new ExecDeadline());
        opts.signal.addEventListener("abort", () => req.destroy(new ExecDeadline()), { once: true });
      }
      req.on("error", reject);
      req.end(body);
    });
    const state = await this.json<{ ExitCode: number | null; Running: boolean }>("GET", `/exec/${created.Id}/json`);
    return { exitCode: state.ExitCode, stdout: out.stdout, stderr: out.stderr };
  }

  putArchive(id: string, dir: string, tar: Buffer) {
    return this.raw("PUT", `/containers/${id}/archive?path=${encodeURIComponent(dir)}`, tar, { "Content-Type": "application/x-tar" })
      .then((r) => { if (r.status >= 400) throw new DockerError(r.status, r.body.toString("utf8")); });
  }
  async getArchive(id: string, path: string): Promise<Buffer> {
    const r = await this.raw("GET", `/containers/${id}/archive?path=${encodeURIComponent(path)}`);
    if (r.status >= 400) throw new DockerError(r.status, r.status === 404 ? "No such file" : r.body.toString("utf8"));
    return r.body;
  }
}

export class ExecDeadline extends Error {
  constructor() { super("exec exceeded its deadline"); }
}

function ignoreGone(e: unknown) {
  if (e instanceof DockerError && (e.status === 404 || e.status === 409)) return undefined;
  throw e;
}

/** Keeps the first `limit` bytes; counts the total. */
export class Capped {
  readonly #limit: number;
  readonly #chunks: Buffer[] = [];
  #kept = 0;
  total = 0;
  constructor(limit: number) { this.#limit = limit; }
  push(chunk: Buffer) {
    this.total += chunk.length;
    if (this.#kept >= this.#limit) return;
    const slice = chunk.subarray(0, this.#limit - this.#kept);
    this.#chunks.push(slice);
    this.#kept += slice.length;
  }
  get truncated() { return this.total > this.#kept; }
  toString() { return Buffer.concat(this.#chunks).toString("utf8"); }
}

/** Docker's multiplexed stream: 8-byte header (stream, 0,0,0, uint32 size) + payload. */
export class Demux {
  #buffer = Buffer.alloc(0);
  readonly #emit: (stream: number, chunk: Buffer) => void;
  constructor(emit: (stream: number, chunk: Buffer) => void) { this.#emit = emit; }
  push(chunk: Buffer) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 8) {
      const size = this.#buffer.readUInt32BE(4);
      if (this.#buffer.length < 8 + size) return;
      this.#emit(this.#buffer[0]!, this.#buffer.subarray(8, 8 + size));
      this.#buffer = this.#buffer.subarray(8 + size);
    }
  }
}
