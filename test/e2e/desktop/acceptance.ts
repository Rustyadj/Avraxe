// Desktop connector acceptance on a SIMULATED desktop (Xvfb in Docker), not a physical device.
//   AVRAXE_TEST_DATABASE_URL=postgresql://... node --experimental-strip-types test/e2e/desktop/acceptance.ts
// Starts a throwaway API + database on the host, runs the real connector inside the
// avraxe-desktop-e2e:1 container (build: docker build -t avraxe-desktop-e2e:1 test/e2e/desktop),
// drives screen, keyboard, mouse, clipboard, apps, shell and Chromium through the Avraxe API,
// verifies each effect independently inside the virtual display, then revokes the device.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { testDatabase, tenant } from "../../helpers.ts";
import { fakeRuntime } from "../../fake-runtime.ts";
import { createApp } from "../../../src/http/app.ts";

const connectorDir = new URL("../../../connector/", import.meta.url).pathname;
const { db, drop } = await testDatabase();
const server = createApp({ db, registry: fakeRuntime({}).registry, embedder: null, vectorMaxDistance: 0.35, chatWaitMs: 1000, log: () => undefined });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const { token } = await tenant(db, "Desktop owner");
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed++; };
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { Authorization: "Bearer " + token, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return (await res.json()) as any;
};
const name = "avraxe-desktop-e2e-" + randomBytes(3).toString("hex");
let container: ReturnType<typeof spawn> | undefined;
try {
  const enrol = await api("POST", "/api/device-enrollments", { name: "Xvfb desktop", grants: ["screen", "input", "shell", "files", "apps", "browser", "clipboard"] });
  container = spawn("docker", ["run", "--rm", "--name", name, "--network", "host", "--shm-size", "512m", "-v", `${connectorDir}:/connector:ro`, "avraxe-desktop-e2e:1", base, enrol.code], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  container.stdout!.on("data", (d) => (logs += d)); container.stderr!.on("data", (d) => (logs += d));
  const exited = new Promise<number | null>((r) => container!.on("exit", (c) => r(c)));
  let device: any;
  for (let i = 0; i < 300 && !device?.online; i++) {
    await new Promise((r) => setTimeout(r, 200));
    device = (await api("GET", "/api/devices"))[0];
  }
  check("device enrolled and online", !!device?.online, device ? "" : logs.slice(-500));
  const id = device.id;
  const cmd = async (action: string, args: Record<string, unknown> = {}) => {
    const c = await api("POST", `/api/devices/${id}/commands`, { action, args, waitMs: 60_000, timeoutMs: 45_000 });
    if (c.status !== "succeeded") console.log(`     ${action}: ${c.status} ${c.error ?? c.code ?? ""}`);
    return c;
  };
  const sh = async (command: string) => (await cmd("shell.exec", { command })).result?.stdout?.trim() ?? "";

  const info = (await cmd("system.info")).result;
  check("capability discovery", info?.session === "x11" && info.tools.input === "xdotool" && info.tools.screenshot === "import" && info.tools.clipboard === "xclip" && !!info.tools.browser,
    JSON.stringify(info?.tools));

  const shot1 = (await cmd("screen.capture")).result;
  check("screenshot of the virtual display", shot1?.format === "png" && shot1.width === 1280 && shot1.height === 800, `${shot1?.width}x${shot1?.height}, ${shot1?.bytes} bytes`);

  const launched = (await cmd("app.launch", { command: "xterm", args: ["-geometry", "100x30+0+0", "-e", "bash"] })).result;
  let wid = "";
  for (let i = 0; i < 50 && !wid; i++) { await new Promise((r) => setTimeout(r, 200)); wid = await sh("xdotool search --class xterm | head -n1"); }
  check("application launched (xterm window exists)", !!launched?.pid && !!wid, `pid ${launched?.pid}, window ${wid}`);

  await cmd("input.mouse", { action: "click", x: 200, y: 150 });
  const loc = await sh("xdotool getmouselocation --shell | head -2 | tr '\\n' ' '");
  check("mouse moved and clicked", loc.includes("X=200") && loc.includes("Y=150"), loc);

  const nonce = randomBytes(4).toString("hex");
  await cmd("input.keyboard", { action: "type", text: `echo typed-${nonce} > /tmp/typed.txt\n` });
  let typed = "";
  for (let i = 0; i < 25 && !typed.includes(nonce); i++) { await new Promise((r) => setTimeout(r, 200)); typed = await sh("cat /tmp/typed.txt 2>/dev/null"); }
  check("keyboard typed into the GUI terminal (xterm ran the command)", typed === `typed-${nonce}`, typed);
  const shot2 = (await cmd("screen.capture")).result;
  check("screen shows the GUI activity (differs from the empty display)", !!shot2 && shot2.data !== shot1?.data && shot2.bytes > shot1.bytes, `${shot1?.bytes} → ${shot2?.bytes} bytes`);
  await cmd("input.keyboard", { action: "key", keys: "ctrl+d" });
  let gone = false;
  for (let i = 0; i < 25 && !gone; i++) { await new Promise((r) => setTimeout(r, 200)); gone = !(await sh("xdotool search --class xterm | head -n1")); }
  check("key combo delivered (ctrl+d closed the terminal)", gone);

  await cmd("clipboard.write", { text: `clip-${nonce}` });
  const clip = (await cmd("clipboard.read")).result?.text;
  check("clipboard round trip", clip === `clip-${nonce}`, clip);
  check("clipboard visible to other X clients", (await sh("xclip -selection clipboard -o")) === `clip-${nonce}`);

  const nav = (await cmd("browser.navigate", { url: `data:text/html,<title>Avraxe ${nonce}</title><h1 id=h>hello ${nonce}</h1><input id=i>` })).result;
  check("browser navigate", nav?.title === `Avraxe ${nonce}`, nav?.title);
  const ev = (await cmd("browser.evaluate", { expression: "document.getElementById('h').textContent" })).result;
  check("browser evaluate", ev?.value === `hello ${nonce}`, ev?.value);
  await cmd("browser.evaluate", { expression: "document.getElementById('i').focus()" });
  const bshot = (await cmd("browser.screenshot")).result;
  check("browser screenshot", bshot?.format === "png" && bshot.width > 0, `${bshot?.width}x${bshot?.height}`);

  const fw = await cmd("file.write", { path: "/tmp/avx-file.txt", data: nonce });
  const fr = await cmd("file.read", { path: "/tmp/avx-file.txt" });
  check("file write/read", fw.status === "succeeded" && fr.result?.data === nonce);
  check("file access outside roots refused", (await cmd("file.read", { path: "/etc/shadow" })).status === "failed");

  const audit = await api("GET", `/api/devices/${id}/audit?limit=500`);
  check("every command audited", audit.filter((a: any) => a.event === "command.queued").length === audit.filter((a: any) => a.event.startsWith("command.succeeded") || a.event === "command.failed").length);

  await api("POST", `/api/devices/${id}/revoke`);
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 30_000))]);
  check("emergency revoke stops the connector", code === 0, String(code));
} finally {
  spawn("docker", ["rm", "-f", name], { stdio: "ignore" });
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await new Promise((r) => setTimeout(r, 600));
  await drop();
}
console.log(failed ? `desktop acceptance FAILED (${failed}) — simulated Xvfb desktop` : "desktop acceptance passed — simulated Xvfb desktop (not a physical device)");
process.exit(failed ? 1 : 0);
