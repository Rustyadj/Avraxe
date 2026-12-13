import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { appendFile, chmod, mkdir, unlink } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";
import { posix } from "node:path";
import { decodeEgressScope, hostAllowed, scopeAllows } from "./policy.ts";

/**
 * Outbound proxy for sandboxes granted network "egress". Sandboxes have no
 * network interface: they reach this proxy only through a Unix socket. Each
 * session authenticates with an HMAC the broker derived from its session id.
 * Destinations are resolved here and the connection goes to the checked IP, so a
 * DNS answer cannot redirect a request to the host or a private network.
 */

export interface EgressConfig {
  key: Buffer;
  ports: number[];
  deny: BlockList;
  auditDir: string | null;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  /** Host patterns a tenant may reach (policy egressAllow); undefined tenant = a pre-v2 session credential. */
  allowedHosts?: (tenantId: string | undefined) => string[];
}

const SESSION_ID = "([0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
// "<session>", "<session>.<tenant>", or "<session>.<tenant>.<hex engagement scope>"; the HMAC covers all of it.
const PROXY_USER = new RegExp(`^${SESSION_ID}(\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\\.(?:[0-9a-f]{2}){1,1500})?)?$`);

const PRIVATE_V4 = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
  "224.0.0.0/4", "240.0.0.0/4"];
// No ::ffff:0:0/96 here: BlockList applies IPv4-mapped rules to plain IPv4, which would
// deny every IPv4 address. Mapped addresses are unwrapped to IPv4 before checking instead.
const PRIVATE_V6 = ["::/128", "::1/128", "64:ff9b::/96", "100::/64", "fc00::/7", "fe80::/10", "ff00::/8"];

/** "::ffff:10.0.0.1" → "10.0.0.1" so it is judged by the IPv4 rules. */
export function unmap(address: string): { address: string; family: 4 | 6 } {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (m) return { address: m[1]!, family: 4 };
  return { address, family: isIP(address) === 6 ? 6 : 4 };
}

/** Non-public ranges plus any extra CIDRs (the host's own public addresses). */
export function denyList(extra: string[]): BlockList {
  const list = new BlockList();
  for (const cidr of PRIVATE_V4) { const [a, p] = cidr.split("/"); list.addSubnet(a!, Number(p), "ipv4"); }
  for (const cidr of PRIVATE_V6) { const [a, p] = cidr.split("/"); list.addSubnet(a!, Number(p), "ipv6"); }
  for (const raw of extra.map((s) => s.trim()).filter(Boolean)) {
    const [a, p] = raw.split("/");
    const family = isIP(a!);
    if (!family) throw new Error(`invalid deny entry ${raw}`);
    list.addSubnet(a!, Number(p ?? (family === 4 ? 32 : 128)), family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/** Connect to the first address that answers; every candidate was already checked. */
function connectFirst(addresses: string[], port: number): Promise<{ socket: Socket; ip: string }> {
  return new Promise((resolve, reject) => {
    const attempt = (i: number) => {
      if (i >= addresses.length) return reject(new Refused(502, "no allowed address answered"));
      const socket = connect({ host: addresses[i]!, port, timeout: 10_000 });
      socket.once("connect", () => { socket.setTimeout(0); socket.removeAllListeners("error"); resolve({ socket, ip: addresses[i]! }); });
      socket.once("timeout", () => { socket.destroy(); attempt(i + 1); });
      socket.once("error", () => { socket.destroy(); attempt(i + 1); });
    };
    attempt(0);
  });
}
async function firstReachable(addresses: string[], port: number): Promise<string> {
  const { socket, ip } = await connectFirst(addresses, port);
  socket.destroy();
  return ip;
}

class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export class EgressProxy {
  readonly #c: EgressConfig;
  readonly #log: (message: string, fields?: Record<string, unknown>) => void;

  constructor(config: EgressConfig) {
    this.#c = config;
    this.#log = config.log ?? ((message, fields) => console.log(JSON.stringify({ level: "info", time: new Date().toISOString(), message, ...fields })));
  }

  /** Authenticates the sandbox; the user is "<session>" (pre-v2) or "<session>.<tenant>", both HMAC-bound. */
  #session(req: IncomingMessage): { session: string; tenant: string | undefined; scope?: string[] } {
    const header = req.headers["proxy-authorization"] ?? "";
    const decoded = /^Basic (.+)$/i.exec(header)?.[1];
    const [user, password] = decoded ? Buffer.from(decoded, "base64").toString("utf8").split(":", 2) : [];
    if (!user || !password || !PROXY_USER.test(user)) throw new Refused(407, "proxy authentication required");
    const expected = createHmac("sha256", this.#c.key).update("egress:" + user).digest();
    const given = Buffer.from(password, "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Refused(407, "proxy authentication failed");
    const [session, tenant, scope] = user.split(".", 3);
    return { session: session!, tenant, ...(scope ? { scope: decodeEgressScope(scope) } : {}) };
  }

  #checkHost(tenant: string | undefined, host: string, scope?: string[]) {
    const patterns = this.#c.allowedHosts?.(tenant) ?? ["*"];
    if (!hostAllowed(host, patterns)) throw new Refused(403, `${host} is not on this tenant's egress allowlist`);
    // A session bound to an engagement reaches only its authorized scope, minus exclusions.
    if (scope && !scopeAllows(host, scope)) throw new Refused(403, `${host} is outside this session's authorized scope`);
  }

  /** Resolve and return the allowed addresses, IPv4 first; refuse if there are none. */
  async targets(host: string, port: number): Promise<string[]> {
    if (!this.#c.ports.includes(port)) throw new Refused(403, `port ${port} is not allowed`);
    const bare = host.replace(/^\[(.*)\]$/, "$1");
    const addresses = isIP(bare) ? [{ address: bare, family: isIP(bare) }]
      : await (this.#c.resolve ?? ((h) => lookup(h, { all: true, verbatim: true })))(bare).catch(() => []);
    if (addresses.length === 0) throw new Refused(502, `cannot resolve ${host}`);
    const allowed = addresses.map(({ address }) => unmap(address))
      .filter(({ address, family }) => !this.#c.deny.check(address, family === 6 ? "ipv6" : "ipv4"))
      .sort((a, b) => a.family - b.family)
      .map(({ address }) => address);
    if (allowed.length === 0) throw new Refused(403, `${host} resolves only to denied addresses`);
    return allowed;
  }

  async #audit(entry: Record<string, unknown>) {
    const record = { time: new Date().toISOString(), event: "egress", ...entry };
    this.#log("egress", record);
    if (!this.#c.auditDir) return;
    await mkdir(this.#c.auditDir, { recursive: true });
    await appendFile(posix.join(this.#c.auditDir, `egress-${record.time.slice(0, 10)}.jsonl`), JSON.stringify(record) + "\n", { mode: 0o600 });
  }

  server(): Server {
    const server = createServer((req, res) => {
      // Plain-HTTP forwarding: absolute-form request URI.
      (async () => {
        const { session, tenant, scope } = this.#session(req);
        const url = new URL(req.url ?? "");
        if (url.protocol !== "http:") throw new Refused(400, "only http:// is forwarded; use CONNECT for https");
        this.#checkHost(tenant, url.hostname, scope);
        const port = Number(url.port || 80);
        const ip = await firstReachable(await this.targets(url.hostname, port), port);
        await this.#audit({ session, tenant, method: req.method, host: url.hostname, port, ip, decision: "allow" });
        const headers = { ...req.headers };
        delete headers["proxy-authorization"];
        delete headers["proxy-connection"];
        const upstream = httpRequest({ host: ip, port, method: req.method, path: url.pathname + url.search, headers: { ...headers, host: url.host }, timeout: 60_000 }, (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        });
        upstream.on("timeout", () => upstream.destroy(new Error("upstream timeout")));
        upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.pipe(upstream);
      })().catch(async (error: unknown) => {
        const status = error instanceof Refused ? error.status : 502;
        await this.#audit({ decision: "deny", method: req.method, target: req.url?.slice(0, 300), reason: String((error as Error).message) }).catch(() => undefined);
        res.writeHead(status, status === 407 ? { "Proxy-Authenticate": 'Basic realm="avraxe-egress"' } : {});
        res.end(String((error as Error).message));
      });
    });
    server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      (async () => {
        const { session, tenant, scope } = this.#session(req);
        const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? "");
        if (!m) throw new Refused(400, "CONNECT target must be host:port");
        const host = m[1]!;
        const port = Number(m[2]);
        this.#checkHost(tenant, host, scope);
        const candidates = await this.targets(host, port);
        const { socket: upstream, ip } = await connectFirst(candidates, port);
        let bytes = 0;
        {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.on("data", (d: Buffer) => { bytes += d.length; });
          upstream.pipe(client);
          client.pipe(upstream);
        }
        const done = () => { client.destroy(); upstream.destroy(); };
        upstream.on("timeout", done);
        upstream.on("error", () => { if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
        client.on("error", done);
        upstream.on("close", () => void this.#audit({ session, tenant, method: "CONNECT", host, port, ip, decision: "allow", bytesIn: bytes }).catch(() => undefined));
      })().catch(async (error: unknown) => {
        const status = error instanceof Refused ? error.status : 502;
        await this.#audit({ decision: "deny", method: "CONNECT", target: req.url?.slice(0, 300), reason: String((error as Error).message) }).catch(() => undefined);
        client.end(`HTTP/1.1 ${status} ${status === 407 ? "Proxy Authentication Required" : status === 403 ? "Forbidden" : "Bad Gateway"}\r\n`
          + (status === 407 ? 'Proxy-Authenticate: Basic realm="avraxe-egress"\r\n' : "") + "\r\n");
      });
    });
    return server;
  }

  /** Listen on a Unix socket any sandbox user can connect to (the mount itself is the access control). */
  async listenUnix(path: string): Promise<Server> {
    await unlink(path).catch(() => undefined);
    const server = this.server();
    await new Promise<void>((resolve) => server.listen(path, resolve));
    await chmod(path, 0o666);
    return server;
  }
}
