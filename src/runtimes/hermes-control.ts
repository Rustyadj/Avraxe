import { spawn } from "node:child_process";
import { chown, copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { DEFAULT_YES_DIRECTIVE, DEFAULT_YES_VERSION } from "../recovery/policy.ts";

/**
 * Hermes control plane (host side): Avraxe discovers the Hermes agent containers on this host and
 * manages them through Docker and Hermes' own files and CLI, without changing Hermes internals.
 * Every file change is backed up first under <data>/backups/avraxe/<time>/ and touches only the
 * Avraxe-managed blocks, so the owner's settings, personality, memory and history are preserved.
 */

export const SOUL_BEGIN = "<!-- avraxe:default-yes:begin -->";
export const SOUL_END = "<!-- avraxe:default-yes:end -->";
export const MCP_MARK = "# avraxe-control-plane (managed by Avraxe OS; remove this block to disconnect)";

export interface HermesInfo {
  name: string; container: string; state: string; status: string; image: string; dataDir: string | null;
  apiPort: number; healthy: boolean; version: string | null; model: string | null; provider: string | null;
  directive: string | null; avraxeConnected: boolean; cpu: string | null; memory: string | null;
}

export async function run(program: string, args: string[], timeoutMs = 60_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (b: Buffer) => { if (stdout.length < 1_000_000) stdout += b; });
  child.stderr.on("data", (b: Buffer) => { if (stderr.length < 200_000) stderr += b; });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const [code] = await once(child, "close") as [number | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}

const NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
/** Avraxe calls an agent by its container name without the "hermes-" prefix (lisa, nathan2). */
export const shortName = (container: string) => container.replace(/^hermes-/, "");

/** The model block's default/provider, read without a YAML library so comments and layout survive edits. */
export function readModel(config: string): { model: string | null; provider: string | null } {
  const block = /^model:\n((?:[ \t]+.*\n?)*)/m.exec(config)?.[1] ?? "";
  const field = (k: string) => new RegExp(`^[ \\t]+${k}:[ \\t]*["']?([^"'\\n#]+?)["']?[ \\t]*(?:#.*)?$`, "m").exec(block)?.[1]?.trim() ?? null;
  return { model: field("default"), provider: field("provider") };
}

export function setModel(config: string, model: string, provider?: string): string {
  const match = /^model:\n((?:[ \t]+.*\n?)*)/m.exec(config);
  if (!match) return `${config.trimEnd()}\nmodel:\n  default: ${model}\n${provider ? `  provider: ${provider}\n` : ""}`;
  let block = match[1]!;
  const put = (k: string, v: string) => {
    const re = new RegExp(`^([ \\t]+)${k}:.*$`, "m");
    block = re.test(block) ? block.replace(re, `$1${k}: ${v}`) : `  ${k}: ${v}\n${block}`;
  };
  put("default", model);
  if (provider) put("provider", provider);
  return config.slice(0, match.index) + "model:\n" + block + config.slice(match.index + match[0].length);
}

/** SOUL.md with the DEFAULT YES block present (replaced in place when its version changed). */
export function withDirective(soul: string): string {
  const block = `${SOUL_BEGIN}\n## Avraxe OS operating directive (${DEFAULT_YES_VERSION})\n\n${DEFAULT_YES_DIRECTIVE}\n\nYou are managed by Avraxe OS, the owner's control plane. Use the \`avraxe\` MCP tools to reach other agents and the shared Avraxe memory.\n${SOUL_END}`;
  const start = soul.indexOf(SOUL_BEGIN);
  const end = soul.indexOf(SOUL_END);
  if (start >= 0 && end > start) return soul.slice(0, start) + block + soul.slice(end + SOUL_END.length);
  return `${soul.trimEnd()}\n\n${block}\n`;
}
export const directiveVersion = (soul: string) => soul.includes(SOUL_BEGIN) ? (/\((default-yes\/\d+)\)/.exec(soul)?.[1] ?? "unknown") : null;

/** config.yaml with the Avraxe MCP server under mcp_servers (replaced in place, other servers untouched). */
export function withAvraxeMcp(config: string, url: string, token: string): string {
  const server = (credential: string) => `  avraxe:\n    url: ${url}\n    headers:\n      Authorization: Bearer ${credential}\n    timeout: 300\n    connect_timeout: 30\n`;
  const entry = `  ${MCP_MARK}\n${server(token)}  # avraxe-control-plane:end\n`;
  const section = /^mcp_servers:[ \t]*(\{\})?[ \t]*\n/m.exec(config);
  const at = section ? section.index + section[0].length : config.length;
  const afterSection = config.slice(at);
  const nextSection = afterSection.search(/^[^ \t#\r\n]/m);
  const body = nextSection < 0 ? afterSection : afterSection.slice(0, nextSection);
  const keys = [...body.matchAll(/^  (?:avraxe|"avraxe"|'avraxe')[ \t]*:/gm)];
  if (keys.length > 1) throw new Error("Hermes has duplicate Avraxe MCP entries");
  const begin = config.indexOf(`  ${MCP_MARK}\n`);
  const endMark = "  # avraxe-control-plane:end\n";
  if (begin >= 0) {
    const end = config.indexOf(endMark, begin);
    if (end > begin) return config.slice(0, begin) + entry + config.slice(end + endMark.length);
  }
  if (!section) return `${config.trimEnd()}\nmcp_servers:\n${entry}`;
  if (section[1]) return config.slice(0, section.index) + "mcp_servers:\n" + entry + config.slice(section.index + section[0].length);
  const existing = keys[0];
  if (existing) {
    // Hermes may rewrite its YAML and discard comments. Recover only the exact managed layout.
    const start = at + existing.index!;
    const block = /^  avraxe:\n(?:    [^\n]*\n)+/.exec(config.slice(start))?.[0];
    const credential = block && /^      Authorization: Bearer (avx_[A-Za-z0-9_-]{43})$/m.exec(block)?.[1];
    if (!credential || block !== server(credential)) throw new Error("Hermes has an unmanaged Avraxe MCP entry");
    return config.slice(0, start) + entry + config.slice(start + block.length);
  }
  return config.slice(0, at) + entry + config.slice(at);
}
export const avraxeConnected = (config: string) => config.includes(MCP_MARK);

export function hermesControl(options: { avraxeMcpUrl: string }) {
  async function inspect(container: string) {
    const out = await run("docker", ["inspect", container], 20_000);
    if (out.code !== 0) throw Object.assign(new Error("No such Hermes container"), { status: 404 });
    return JSON.parse(out.stdout)[0] as Record<string, any>;
  }
  async function dataDir(container: string): Promise<string | null> {
    const info = await inspect(container);
    return (info.Mounts as any[]).find((m) => m.Destination === "/opt/data")?.Source ?? null;
  }
  async function apiPort(dir: string | null) {
    const env = dir ? await readFile(join(dir, ".env"), "utf8").catch(() => "") : "";
    return Number(/^API_SERVER_PORT=(\d+)/m.exec(env)?.[1] ?? 8642);
  }
  async function backup(dir: string, file: string) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = join(dir, "backups", "avraxe", stamp);
    await mkdir(target, { recursive: true });
    await copyFile(join(dir, file), join(target, file.replace(/\//g, "_")));
    const owner = await stat(dir);
    await chown(join(dir, "backups", "avraxe"), owner.uid, owner.gid).catch(() => undefined);
    await chown(target, owner.uid, owner.gid).catch(() => undefined);
    await chown(join(target, file.replace(/\//g, "_")), owner.uid, owner.gid).catch(() => undefined);
    return join(target, file);
  }
  /** Write in place so the file keeps its owner and mode. */
  async function rewrite(dir: string, file: string, next: (current: string) => string) {
    const path = join(dir, file);
    const current = await readFile(path, "utf8");
    const updated = next(current);
    if (updated === current) return { changed: false, backup: null };
    const saved = await backup(dir, file);
    await writeFile(path, updated);
    return { changed: true, backup: saved };
  }

  async function list(): Promise<HermesInfo[]> {
    const ps = await run("docker", ["ps", "-a", "--format", "{{json .}}"], 20_000);
    const rows = ps.stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>)
      .filter((r) => /hermes-agent/.test(r.Image ?? ""));
    const stats = await run("docker", ["stats", "--no-stream", "--format", "{{json .}}", ...rows.map((r) => r.Names!)], 30_000).catch(() => null);
    const usage = new Map((stats?.stdout ?? "").trim().split("\n").filter(Boolean).map((l) => { const s = JSON.parse(l); return [s.Name, s]; }));
    return Promise.all(rows.map(async (r) => {
      const container = r.Names!;
      const dir = await dataDir(container).catch(() => null);
      const config = dir ? await readFile(join(dir, "config.yaml"), "utf8").catch(() => "") : "";
      const soul = dir ? await readFile(join(dir, "SOUL.md"), "utf8").catch(() => "") : "";
      const port = await apiPort(dir);
      const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) }).then((x) => x.ok ? x.json() : null).catch(() => null) as any;
      const u = usage.get(container);
      return { name: shortName(container), container, state: r.State ?? "unknown", status: r.Status ?? "", image: r.Image ?? "", dataDir: dir,
        apiPort: port, healthy: health?.status === "ok", version: health?.version ?? null, ...readModel(config),
        directive: directiveVersion(soul), avraxeConnected: avraxeConnected(config), cpu: u?.CPUPerc ?? null, memory: u?.MemUsage ?? null };
    }));
  }

  async function container(name: string) {
    const all = await list();
    const found = all.find((h) => h.name === name || h.container === name);
    if (!found) throw Object.assign(new Error(`No Hermes agent named ${name}. Known: ${all.map((h) => h.name).join(", ") || "none"}`), { status: 404 });
    return found;
  }

  async function act(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!NAME.test(name)) throw Object.assign(new Error("Invalid agent name"), { status: 400 });
    const h = await container(name);
    const action = String(input.action);
    if (["start", "stop", "restart"].includes(action)) {
      const out = await run("docker", [action, h.container], 120_000);
      if (out.code !== 0) throw new Error(`docker ${action} failed: ${out.stderr.trim().slice(0, 300)}`);
      // Report readiness: wait for the Hermes API to answer again.
      let ready = action === "stop";
      for (let i = 0; i < 60 && !ready; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        ready = await fetch(`http://127.0.0.1:${h.apiPort}/health`, { signal: AbortSignal.timeout(2000) }).then((x) => x.ok).catch(() => false);
      }
      return { action, agent: h.name, ready, state: (await container(h.name)) };
    }
    if (!h.dataDir) throw new Error("This Hermes container has no /opt/data volume");
    if (action === "set_model") {
      if (typeof input.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/.test(input.model)) throw Object.assign(new Error("Invalid model"), { status: 400 });
      const provider = typeof input.provider === "string" && /^[a-z0-9_-]{1,40}$/.test(input.provider) ? input.provider : undefined;
      const result = await rewrite(h.dataDir, "config.yaml", (c) => setModel(c, input.model as string, provider));
      return { action, agent: h.name, ...result, model: input.model, restartNeeded: result.changed };
    }
    if (action === "sync") {
      const soul = await rewrite(h.dataDir, "SOUL.md", withDirective);
      let mcp: { changed: boolean; backup: string | null } | null = null;
      if (typeof input.mcpToken === "string" && /^avx_[A-Za-z0-9_-]{43}$/.test(input.mcpToken)) {
        mcp = await rewrite(h.dataDir, "config.yaml", (c) => withAvraxeMcp(c, options.avraxeMcpUrl, input.mcpToken as string));
      }
      return { action, agent: h.name, directive: DEFAULT_YES_VERSION, soul, mcp, restartNeeded: Boolean(soul.changed || mcp?.changed) };
    }
    if (action === "cli") {
      const args = Array.isArray(input.args) ? input.args : [];
      if (!args.length || args.length > 40 || args.some((a) => typeof a !== "string" || a.length > 2000)) throw Object.assign(new Error("args must be 1-40 strings"), { status: 400 });
      const out = await run("docker", ["exec", h.container, "hermes", ...(args as string[])], 180_000);
      return { action, agent: h.name, exitCode: out.code, stdout: out.stdout.slice(-60_000), stderr: out.stderr.slice(-8000) };
    }
    throw Object.assign(new Error("action must be start, stop, restart, set_model, sync or cli"), { status: 400 });
  }

  return { list, act };
}
