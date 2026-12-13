// Desktop connectors: enrolment, signed link, grants (server and local), commands,
// pause/revoke, local disconnect, reconnection and audit. The connector under test is the
// real connector/avraxe-connector.mjs, run as a child process with its own config home.
// GUI actions (screen, input, clipboard, browser) are exercised in test/e2e/desktop-xvfb.sh.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { testDatabase, tenant } from "./helpers.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import type { Db } from "../src/db/pool.ts";
import { createApp } from "../src/http/app.ts";
import { signingPayload } from "../src/devices/devices.ts";

const CONNECTOR = new URL("../connector/avraxe-connector.mjs", import.meta.url).pathname;
let db: Db;
let drop: () => Promise<void>;
let server: Server;
let port = 0;
let base: string;
let owner: string;
let other: string;
const homes: string[] = [];
const children: ChildProcess[] = [];

function startServer(listenPort = 0) {
  server = createApp({ db, registry: fakeRuntime({}).registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 1000, log: (m, f) => { if (m === "request failed") console.error(m, f); } });
  return new Promise<void>((r) => server.listen(listenPort, "127.0.0.1", () => { port = (server.address() as AddressInfo).port; base = `http://127.0.0.1:${port}`; r(); }));
}
const stopServer = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });

before(async () => {
  ({ db, drop } = await testDatabase());
  await startServer();
  owner = (await tenant(db, "Owner")).token;
  other = (await tenant(db, "Other")).token;
});
after(async () => {
  for (const c of children) c.kill("SIGKILL");
  await stopServer();
  await new Promise((r) => setTimeout(r, 600)); // let in-flight long-polls notice the closed socket
  await drop();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

const api = async (token: string | null, method: string, p: string, body?: unknown) => {
  const res = await fetch(base + p, {
    method,
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

function connector(home: string, args: string[]) {
  const child = spawn(process.execPath, [CONNECTOR, ...args], { env: { ...process.env, AVRAXE_CONNECTOR_HOME: home, DISPLAY: "", WAYLAND_DISPLAY: "" } });
  children.push(child);
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, output: () => out, exited };
}
async function runOnce(home: string, args: string[]) {
  const c = connector(home, args);
  const code = await c.exited;
  return { code, out: c.output() };
}
async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 100));
  }
}
async function enrolled(name: string, grants: string[], extra: string[] = []) {
  const e = await api(owner, "POST", "/api/device-enrollments", { name, grants });
  assert.equal(e.status, 201);
  const home = mkdtempSync(path.join(os.tmpdir(), "avx-conn-"));
  homes.push(home);
  const r = await runOnce(home, ["enroll", "--server", base, "--code", e.json.code, "--roots", home, ...extra]);
  assert.equal(r.code, 0, r.out);
  const cfg = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"));
  return { home, deviceId: cfg.deviceId as string, code: e.json.code as string };
}
const command = (deviceId: string, action: string, args: Record<string, unknown> = {}, token = owner) =>
  api(token, "POST", `/api/devices/${deviceId}/commands`, { action, args, waitMs: 15_000, timeoutMs: 10_000 });

test("agent grants scope observation to a device and cancel commands on withdrawal", async () => {
  const { home, deviceId } = await enrolled("Agent fixture", ["screen", "shell"]);
  const agent = (await api(owner, "POST", "/api/agents", { name: "Observer", role: "Operator" })).json;
  const sibling = (await api(owner, "POST", "/api/agents", { name: "Sibling", role: "Operator" })).json;
  const credential = async (agentId: string) =>
    (await api(owner, "POST", "/api/principals", { name: "Observer token", role: "operator", agentId })).json.token;
  const token = await credential(agent.id), ungranted = await credential(sibling.id);
  const grants = `/api/devices/${deviceId}/agents/${agent.id}/grants`;
  const queue = (actor: string, action: string) => api(actor, "POST", `/api/devices/${deviceId}/commands`, { action });
  assert.equal((await queue(token, "system.info")).status, 403);
  assert.equal((await api(token, "PUT", grants, { actions: ["system.info"] })).status, 403);
  assert.equal((await api(owner, "PUT", grants, { actions: ["shell.exec"] })).status, 400);
  assert.equal((await api(owner, "PUT", grants, { actions: ["system.info", "screen.capture"] })).status, 200);
  assert.equal((await queue(ungranted, "system.info")).status, 403);
  assert.equal((await queue(token, "shell.exec")).status, 403);
  const queued = await queue(token, "screen.capture");
  assert.equal(queued.status, 202);
  assert.equal((await api(ungranted, "GET", `/api/device-commands/${queued.json.id}`)).status, 404);
  assert.equal((await api(owner, "PUT", grants, { actions: ["system.info"] })).status, 200);
  assert.equal((await api(token, "GET", `/api/device-commands/${queued.json.id}`)).json.status, "cancelled");
  const running = connector(home, ["run"]);
  try {
    const receipt = await command(deviceId, "system.info", {}, token);
    assert.equal(receipt.status, 200);
    assert.equal(receipt.json.status, "succeeded");
  } finally { running.child.kill(); }
});

test("enrolment: owner-only, one-time code, key stays on the device", async () => {
  const viewer = await api(owner, "POST", "/api/principals", { name: "viewer", role: "viewer" });
  assert.equal((await api(viewer.json.token, "POST", "/api/device-enrollments", { name: "x", grants: [] })).status, 403);
  assert.equal((await api(owner, "POST", "/api/device-enrollments", { name: "x", grants: ["root"] })).status, 400);

  const { home, deviceId, code } = await enrolled("Laptop", ["shell", "files"]);
  const key = readFileSync(path.join(home, "device.key"), "utf8");
  assert.match(key, /BEGIN PRIVATE KEY/);
  if (process.platform !== "win32") assert.equal((await import("node:fs")).statSync(path.join(home, "device.key")).mode & 0o777, 0o600);
  const d = await api(owner, "GET", `/api/devices/${deviceId}`);
  assert.equal(d.status, 200);
  assert.deepEqual(d.json.grants, ["info", "shell", "files"]);
  assert.ok(!JSON.stringify(d.json).includes("PRIVATE"), "server never sees the private key");
  assert.equal(d.json.public_key, undefined, "public key is not echoed either");

  // The code is single-use.
  const home2 = mkdtempSync(path.join(os.tmpdir(), "avx-conn-")); homes.push(home2);
  const again = await runOnce(home2, ["enroll", "--server", base, "--code", code]);
  assert.notEqual(again.code, 0);
  assert.match(again.out, /invalid, used or expired/);
  // Other tenants cannot see the device.
  assert.equal((await api(other, "GET", `/api/devices/${deviceId}`)).status, 404);
  assert.equal((await command(deviceId, "system.info", {}, other)).status, 404);
});

test("signed link: bad signature, replay and clock skew are refused", async () => {
  const e = await api(owner, "POST", "/api/device-enrollments", { name: "Raw", grants: [] });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const enrol = await fetch(base + "/api/device-link/enroll", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: e.json.code, platform: "linux", publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64") }),
  });
  assert.equal(enrol.status, 201);
  const { deviceId } = (await enrol.json()) as any;
  const p = "/api/device-link/poll";
  const send = (ts: number, body: string, signer = privateKey, sigPath = p) => fetch(base + p, {
    method: "POST",
    headers: { "content-type": "application/json", "x-avraxe-device": deviceId, "x-avraxe-timestamp": String(ts),
      "x-avraxe-signature": sign(null, Buffer.from(signingPayload("POST", sigPath, String(ts), body)), signer).toString("base64") },
    body,
  });
  const body = JSON.stringify({ waitMs: 0 });
  const t = Date.now();
  assert.equal((await send(t, body)).status, 200);
  const replay = await send(t, body);
  assert.equal(replay.status, 401);
  assert.equal(((await replay.json()) as any).code, "DEVICE_REPLAY");
  assert.equal((await send(t + 1, body, generateKeyPairSync("ed25519").privateKey)).status, 401, "other key");
  assert.equal((await send(t + 2, body, privateKey, "/api/device-link/events")).status, 401, "signature bound to path");
  const tampered = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json", "x-avraxe-device": deviceId,
    "x-avraxe-timestamp": String(t + 3), "x-avraxe-signature": sign(null, Buffer.from(signingPayload("POST", p, String(t + 3), body)), privateKey).toString("base64") },
    body: JSON.stringify({ waitMs: 1 }) });
  assert.equal(tampered.status, 401, "signature bound to body");
  // Out of order is not a replay: a device's concurrent requests may arrive in any order.
  const later = Date.now() + 50, earlier = later - 10;
  assert.equal((await send(later, body)).status, 200);
  assert.equal((await send(earlier, body)).status, 200, "an older but unused timestamp is accepted");
  assert.equal((await send(earlier, body)).status, 401, "but only once");
  const skew = await send(Date.now() - 10 * 60_000, body);
  assert.equal(((await skew.json()) as any).code, "DEVICE_CLOCK_SKEW");
  assert.equal((await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body })).status, 401, "unsigned");
});

test("commands run through the real connector, within server and local grants", async () => {
  const { home, deviceId } = await enrolled("Workstation", ["shell", "files", "screen"], ["--allow", "shell,files"]);
  const run = connector(home, ["run"]);
  await waitFor(async () => (await api(owner, "GET", `/api/devices/${deviceId}`)).json.online);

  const info = await command(deviceId, "system.info");
  assert.equal(info.status, 200, JSON.stringify(info.json));
  assert.equal(info.json.status, "succeeded");
  assert.equal(info.json.result.platform, process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux");
  assert.deepEqual(info.json.result.localGrants, ["info", "shell", "files"]);
  const d = await api(owner, "GET", `/api/devices/${deviceId}`);
  assert.equal(d.json.capabilities.platform, info.json.result.platform, "capabilities discovered on connect");

  const sh = await command(deviceId, "shell.exec", { command: process.platform === "win32" ? "Write-Output 41+1" : "echo $((41+1)); echo err >&2; exit 3" });
  assert.equal(sh.json.status, "succeeded");
  assert.equal(sh.json.result.stdout.trim(), "42");
  assert.equal(sh.json.result.exitCode, 3);
  const slow = await command(deviceId, "shell.exec", { command: "sleep 30", timeoutMs: 1000 });
  assert.equal(slow.json.result.timedOut, true);

  const w = await command(deviceId, "file.write", { path: "notes/a.txt", data: "hello", mkdirs: true });
  assert.equal(w.json.status, "succeeded", JSON.stringify(w.json));
  assert.equal((await command(deviceId, "file.read", { path: "notes/a.txt" })).json.result.data, "hello");
  assert.deepEqual((await command(deviceId, "file.list", { path: "notes" })).json.result.entries, [{ name: "a.txt", type: "file" }]);
  assert.equal((await command(deviceId, "file.stat", { path: "notes/a.txt" })).json.result.size, 5);
  const outside = await command(deviceId, "file.read", { path: "/etc/hostname" });
  assert.equal(outside.json.status, "failed");
  assert.match(outside.json.error, /outside the allowed roots/);
  const traversal = await command(deviceId, "file.read", { path: "../../../etc/passwd" });
  assert.match(traversal.json.error, /outside the allowed roots/);
  assert.equal((await command(deviceId, "file.delete", { path: "notes/a.txt" })).json.status, "succeeded");

  // Server grant present, local grant absent: the device refuses.
  const local = await command(deviceId, "screen.capture");
  assert.equal(local.json.status, "failed");
  assert.match(local.json.error, /not allowed on this device/);
  // No server grant: never queued.
  const denied = await command(deviceId, "clipboard.read");
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, "GRANT_REQUIRED");
  // Viewers cannot command; agent-bound credentials cannot either.
  const viewer = await api(owner, "POST", "/api/principals", { name: "v2", role: "viewer" });
  assert.equal((await command(deviceId, "system.info", {}, viewer.json.token)).status, 403);

  // Withdrawing a grant applies to the next command.
  assert.equal((await api(owner, "PUT", `/api/devices/${deviceId}/grants`, { grants: ["files"] })).status, 200);
  assert.equal((await command(deviceId, "shell.exec", { command: "true" })).status, 403);

  // Pause: still connected, nothing is delivered; resume delivers.
  assert.equal((await api(owner, "POST", `/api/devices/${deviceId}/pause`)).status, 200);
  assert.equal((await command(deviceId, "system.info")).json.code, "DEVICE_NOT_ACTIVE");
  await api(owner, "POST", `/api/devices/${deviceId}/resume`);
  assert.equal((await command(deviceId, "system.info")).json.status, "succeeded");

  // Audit: every queued command, delivery and outcome, without file contents.
  const audit = await api(owner, "GET", `/api/devices/${deviceId}/audit?limit=500`);
  const events = audit.json.map((a: any) => a.event);
  for (const e of ["device.enrolled", "connector.connected", "command.queued", "command.delivered", "command.succeeded", "command.failed", "grants.changed", "device.paused", "device.resumed"]) {
    assert.ok(events.includes(e), `audit has ${e}`);
  }
  assert.ok(!JSON.stringify(audit.json).includes("hello"), "file contents are not audited");
  assert.ok(readFileSync(path.join(home, "audit.log"), "utf8").includes('"action":"shell.exec"'), "local audit log written");

  // Emergency termination: revoke stops the connector and disables it on the device.
  assert.equal((await api(owner, "POST", `/api/devices/${deviceId}/revoke`)).status, 200);
  const code = await Promise.race([run.exited, new Promise((r) => setTimeout(() => r("still running"), 30_000))]);
  assert.equal(code, 0, run.output());
  assert.ok(existsSync(path.join(home, "DISABLED")));
  assert.equal((await command(deviceId, "system.info")).json.code, "DEVICE_NOT_ACTIVE");
  const restart = await runOnce(home, ["run"]);
  assert.equal(restart.code, 3, "a disabled connector does not start");
});

test("owner's local disconnect stops it immediately; it recovers from a server outage", async () => {
  const { home, deviceId } = await enrolled("Desk", ["shell"]);
  const run = connector(home, ["run"]);
  await waitFor(async () => (await api(owner, "GET", `/api/devices/${deviceId}`)).json.online);

  // Server outage and restart on the same port: the connector reconnects by itself.
  const samePort = port;
  await stopServer();
  await new Promise((r) => setTimeout(r, 1500));
  await startServer(samePort);
  const back = await command(deviceId, "shell.exec", { command: "echo back" });
  assert.equal(back.json.status, "succeeded", run.output());
  assert.equal(back.json.result.stdout.trim(), "back");

  const stop = await runOnce(home, ["disconnect"]);
  assert.equal(stop.code, 0);
  const code = await Promise.race([run.exited, new Promise((r) => setTimeout(() => r("still running"), 10_000))]);
  assert.equal(code, 0);
  assert.ok(existsSync(path.join(home, "DISABLED")));
  // Commands queued while it is down expire rather than run later unbounded.
  const queued = await api(owner, "POST", `/api/devices/${deviceId}/commands`, { action: "system.info", timeoutMs: 1000 });
  assert.equal(queued.status, 202);
  assert.equal(queued.json.status, "queued");
  await db.query("UPDATE device_commands SET expires_at = now() - interval '1 second' WHERE id = $1", [queued.json.id]);
  assert.equal((await api(owner, "GET", `/api/device-commands/${queued.json.id}`)).json.status, "expired");
  writeFileSync(path.join(home, "unused"), "");
});

test("connector program and installers are downloadable without credentials", async () => {
  for (const f of ["avraxe-connector.mjs", "install-linux.sh", "install-windows.ps1"]) {
    const res = await fetch(`${base}/connector/${f}`);
    assert.equal(res.status, 200, f);
    assert.equal(await res.text(), readFileSync(new URL(`../connector/${f}`, import.meta.url), "utf8"));
  }
  assert.equal((await fetch(`${base}/connector/../package.json`)).status, 404);
});
