import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY, decodeEgressScope, encodeEgressScope, hostAllowed, limitsFor, parseEgressScope, parsePolicy, scopeAllows } from "../src/sandbox/policy.ts";
import { egressPassword, StreamRedactor, workspacePath } from "../src/sandbox/broker.ts";
import { tarSingleFile, untarFirstFile } from "../src/sandbox/tar.ts";
import { denyList, EgressProxy, unmap } from "../src/sandbox/egress.ts";
import { Capped, Demux } from "../src/sandbox/docker.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";

test("policy: default denies network, browser and secrets", () => {
  const limits = limitsFor(DEFAULT_POLICY, TENANT);
  assert.deepEqual(limits.network, ["none"]);
  assert.deepEqual(limits.profiles, ["shell"]);
  assert.deepEqual(limits.secrets, []);
});

test("policy: tenant grants override only what they name; typos are errors", () => {
  const policy = parsePolicy({ tenants: { [TENANT]: { network: ["none", "egress"], secrets: ["GITHUB_TOKEN"] } } });
  assert.deepEqual(limitsFor(policy, TENANT).network, ["none", "egress"]);
  assert.equal(limitsFor(policy, TENANT).maxSessions, DEFAULT_POLICY.default.maxSessions);
  assert.deepEqual(limitsFor(policy, "22222222-2222-4222-8222-222222222222").network, ["none"]);
  assert.throws(() => parsePolicy({ tenants: { [TENANT]: { netwrok: ["egress"] } } }), /not a known limit/);
  assert.throws(() => parsePolicy({ tenants: { "not-a-uuid": {} } }), /tenant UUID/);
  assert.throws(() => parsePolicy({ tenants: { [TENANT]: { network: ["host"] } } }), /invalid entry/);
  assert.throws(() => parsePolicy({ tenants: { [TENANT]: { profiles: ["root-shell"] } } }), /invalid entry/);
  assert.throws(() => parsePolicy({ tenants: { [TENANT]: { secrets: ["lower"] } } }), /invalid entry/);
  assert.throws(() => parsePolicy({ tenants: { [TENANT]: { maxMemoryMb: -1 } } }), /must be a number/);
  assert.throws(() => parsePolicy({ extra: 1 }), /not a known key/);
});

test("workspace paths cannot leave /workspace", () => {
  assert.equal(workspacePath("a/b.txt"), "/workspace/a/b.txt");
  assert.equal(workspacePath("a/../b.txt"), "/workspace/b.txt");
  assert.equal(workspacePath("/workspace/x"), "/workspace/workspace/x");
  for (const bad of ["../etc/passwd", "a/../../etc", "..", "x\0y"]) assert.throws(() => workspacePath(bad));
});

test("tar: single file round trip and refusals", () => {
  const content = Buffer.from("hello world\n".repeat(100));
  const tar = tarSingleFile("f.txt", content, { mode: 0o600, uid: 10002, gid: 10002 });
  assert.equal(tar.length % 512, 0);
  const back = untarFirstFile(tar, 1 << 20);
  assert.equal(back.name, "f.txt");
  assert.deepEqual(back.content, content);
  assert.throws(() => untarFirstFile(tar, 10), /limit/);
  assert.throws(() => tarSingleFile("a/b", content), /single path segment/);
});

test("docker stream demux and output cap", () => {
  const frame = (stream: number, text: string) => {
    const body = Buffer.from(text);
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  };
  const out: string[] = [];
  const d = new Demux((s, c) => out.push(`${s}:${c}`));
  const all = Buffer.concat([frame(1, "out"), frame(2, "err")]);
  d.push(all.subarray(0, 5));
  d.push(all.subarray(5));
  assert.deepEqual(out, ["1:out", "2:err"]);
  const cap = new Capped(4);
  cap.push(Buffer.from("abc"));
  cap.push(Buffer.from("defg"));
  assert.equal(cap.toString(), "abcd");
  assert.equal(cap.total, 7);
  assert.equal(cap.truncated, true);
});

test("egress deny list: private, loopback, metadata, mapped and host addresses", () => {
  const deny = denyList(["187.124.66.30"]);
  const blocked = (a: string) => { const u = unmap(a); return deny.check(u.address, u.family === 6 ? "ipv6" : "ipv4"); };
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.7.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "187.124.66.30"]) {
    assert.equal(blocked(a), true, `${a} must be denied`);
  }
  // Regression: an IPv4-mapped rule once denied every IPv4 address.
  for (const a of ["1.1.1.1", "172.66.147.243", "104.20.23.154", "8.8.8.8", "2606:4700:10::6814:179a", "172.32.0.1"]) {
    assert.equal(blocked(a), false, `${a} must be allowed`);
  }
});

test("egress proxy: authenticates sessions, checks resolved addresses, prefers IPv4", async (t) => {
  const key = Buffer.from("k".repeat(64));
  const dir = await mkdtemp(join(tmpdir(), "egress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Upstream on loopback stands in for "the internet"; the deny list here excludes loopback
  // only for this test by using an empty custom BlockList.
  const upstream = createServer((_req, res) => res.end("upstream ok"));
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const port = (upstream.address() as { port: number }).port;
  t.after(() => upstream.close());
  const { BlockList } = await import("node:net");
  const deny = new BlockList();
  deny.addSubnet("10.0.0.0", 8, "ipv4");
  const resolve = async (host: string) => ({
    "good.test": [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }],
    "evil.test": [{ address: "10.0.0.5", family: 4 }],
  } as Record<string, { address: string; family: number }[]>)[host] ?? [];
  const owner = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  const allowedHosts = (tenant: string | undefined) => (tenant === other ? ["*.allowed.test"] : ["*"]);
  const proxy = new EgressProxy({ key, ports: [port], deny, auditDir: dir, log: () => {}, resolve, allowedHosts });
  assert.deepEqual(await proxy.targets("good.test", port), ["127.0.0.1", "::1"]);
  await assert.rejects(proxy.targets("evil.test", port), /denied addresses/);
  await assert.rejects(proxy.targets("good.test", port + 1), /not allowed/);
  const socketPath = join(dir, "proxy.sock");
  const server = await proxy.listenUnix(socketPath);
  t.after(() => server.close());

  const session = "a".repeat(24);
  const connectVia = (auth: string | null, target: string) => new Promise<string>((resolve) => {
    const s = connect(socketPath);
    s.on("connect", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: Basic ${Buffer.from(auth).toString("base64")}\r\n` : ""}\r\n`));
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\r\n\r\n")) {
        const status = buf.split(" ")[1]!;
        if (status === "200") s.write("GET / HTTP/1.1\r\nHost: good.test\r\nConnection: close\r\n\r\n");
        else { s.destroy(); resolve(status); }
      }
      if (buf.includes("upstream ok")) { s.destroy(); resolve("200+body"); }
    });
    s.on("error", () => resolve("error"));
  });
  assert.equal(await connectVia(null, `good.test:${port}`), "407");
  assert.equal(await connectVia(`${session}:wrong`, `good.test:${port}`), "407");
  assert.equal(await connectVia(`${session}:${egressPassword(key, session)}`, `evil.test:${port}`), "403");
  assert.equal(await connectVia(`${session}:${egressPassword(key, session)}`, `good.test:${port}`), "200+body");
  const uuidSession = "0f8fad5b-d9cb-469f-a165-70867728950e";
  assert.equal(await connectVia(`${uuidSession}:${egressPassword(key, uuidSession)}`, `good.test:${port}`), "200+body");
  assert.equal(await connectVia(`${uuidSession}:${egressPassword(key, session)}`, `good.test:${port}`), "407");
  // v2 credentials bind the tenant; its allowlist applies, and the tenant cannot be swapped.
  const ownerUser = `${uuidSession}.${owner}`;
  const otherUser = `${uuidSession}.${other}`;
  assert.equal(await connectVia(`${ownerUser}:${egressPassword(key, ownerUser)}`, `good.test:${port}`), "200+body");
  assert.equal(await connectVia(`${otherUser}:${egressPassword(key, otherUser)}`, `good.test:${port}`), "403");
  assert.equal(await connectVia(`${otherUser}:${egressPassword(key, ownerUser)}`, `good.test:${port}`), "407");
  // An engagement scope is part of the HMAC-bound credential: in-scope hosts only, exclusions win,
  // and the scope can be neither widened nor removed without the broker's key.
  const scoped = `${ownerUser}.${encodeEgressScope(parseEgressScope(["good.test", "*.lab.test", "!admin.lab.test"]))}`;
  assert.equal(await connectVia(`${scoped}:${egressPassword(key, scoped)}`, `good.test:${port}`), "200+body");
  const widened = `${ownerUser}.${encodeEgressScope(parseEgressScope(["good.test", "evil.test"]))}`;
  assert.equal(await connectVia(`${widened}:${egressPassword(key, scoped)}`, `good.test:${port}`), "407");
  assert.equal(await connectVia(`${ownerUser}:${egressPassword(key, scoped)}`, `good.test:${port}`), "407");
  const narrow = `${ownerUser}.${encodeEgressScope(parseEgressScope(["other.test"]))}`;
  assert.equal(await connectVia(`${narrow}:${egressPassword(key, narrow)}`, `good.test:${port}`), "403");
});

test("engagement scope: inclusions, exclusions and validation", () => {
  const scope = parseEgressScope(["App.Example.com", "*.lab.example.com", "!admin.lab.example.com"]);
  assert.deepEqual(scope, ["!admin.lab.example.com", "*.lab.example.com", "app.example.com"]);
  assert.equal(scopeAllows("app.example.com", scope), true);
  assert.equal(scopeAllows("api.lab.example.com.", scope), true);
  assert.equal(scopeAllows("admin.lab.example.com", scope), false);
  assert.equal(scopeAllows("example.com", scope), false);
  assert.deepEqual(decodeEgressScope(encodeEgressScope(scope)), scope);
  assert.throws(() => parseEgressScope(["*"]), /not a host pattern/);
  assert.throws(() => parseEgressScope(["!only.example.com"]), /inclusion/);
  assert.throws(() => parseEgressScope([]), /1-32/);
  assert.throws(() => parseEgressScope(["bad host"]), /not a host pattern/);
  assert.ok(Object.hasOwn(DEFAULT_POLICY.profiles, "kali"));
  assert.ok(!DEFAULT_POLICY.default.profiles.includes("kali"), "the Kali profile is never granted by default");
});

test("policy v2: presets, aggregate quotas, egress allowlists, cpu weight", () => {
  const owner = "11111111-1111-4111-8111-111111111111";
  const p = parsePolicy({
    global: { sandboxCpuShares: 256 },
    tenants: { [owner]: { preset: "owner", secrets: ["GITHUB_TOKEN"], egressAllow: ["github.com", "*.github.com"] } },
  });
  const o = limitsFor(p, owner);
  assert.deepEqual(o.profiles, ["shell", "browser", "agents"]);
  assert.deepEqual(o.network, ["none", "egress"]);
  assert.deepEqual(o.secrets, ["GITHUB_TOKEN"]);
  assert.equal(o.maxTotalMemoryMb, 8192);
  assert.equal(p.global.sandboxCpuShares, 256);
  // Nobody else inherits the owner's grants.
  const d = limitsFor(p, "33333333-3333-4333-8333-333333333333");
  assert.deepEqual(d.profiles, ["shell"]);
  assert.deepEqual(d.network, ["none"]);
  assert.deepEqual(d.secrets, []);
  assert.equal(DEFAULT_POLICY.presets.owner!.secrets, undefined, "the owner preset names no secrets");
  assert.throws(() => parsePolicy({ tenants: { [owner]: { preset: "root" } } }), /preset/);
  assert.throws(() => parsePolicy({ tenants: { [owner]: { egressAllow: ["http://x"] } } }), /egressAllow/);
  assert.throws(() => parsePolicy({ global: { sandboxCpuShare: 1 } }), /not a known key/);
  assert.ok(hostAllowed("api.github.com", o.egressAllow));
  assert.ok(hostAllowed("GitHub.com.", o.egressAllow));
  assert.ok(!hostAllowed("evilgithub.com", o.egressAllow));
  assert.ok(!hostAllowed("github.com.evil.test", o.egressAllow));
});

test("stream redaction catches secrets split across chunks", () => {
  const r = new StreamRedactor([{ name: "TOKEN", value: "s3cr3t-value" }]);
  const out = ["abc s3cr", "3t-va", "lue def s3c", "r3t-value"].map((c) => r.push(c)).join("") + r.end();
  assert.equal(out, "abc [REDACTED:TOKEN] def [REDACTED:TOKEN]");
  const plain = new StreamRedactor([]);
  assert.equal(plain.push("x") + plain.end(), "x");
});
