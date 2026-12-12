#!/usr/bin/env node
// Avraxe desktop connector: lets an Avraxe tenant operate this computer, within the
// grants its owner gave on the server AND the grants allowed here, locally.
//
//   avraxe-connector enroll --server https://avraxe.example --code avxd_...   register this device
//   avraxe-connector run                                                        connect and serve
//   avraxe-connector status | grants [set a,b,c] | disconnect | enable
//
// Security model
//   * Outbound only: HTTPS long-poll to the server; nothing listens on this machine
//     (except Chromium's DevTools port on 127.0.0.1 while browser.* actions are in use).
//   * Identity: an Ed25519 key generated here; the private key never leaves this machine.
//     Every request is signed (method, path, increasing timestamp, body hash).
//   * Grants: the server checks its grants before queuing; this connector checks its local
//     grants before running anything. Either side can withdraw.
//   * Owner stop: `disconnect` (or creating the DISABLED file) stops it immediately and keeps
//     it stopped; a server-side revoke makes it stop and disable itself.
//   * Audit: the server records every command; a local audit.log records action and outcome
//     (never file contents, typed text or screenshots).
// Requires Node.js 22+. No dependencies.
import { spawn, execFile } from "node:child_process";
import { createHash, generateKeyPairSync, createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync, statSync, chmodSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const VERSION = "0.1.0";
const PROTOCOL = "avraxe-device-v1";
const GRANTS = ["info", "screen", "input", "shell", "files", "apps", "browser", "clipboard"];
const ACTION_GRANT = {
  "system.info": "info", "screen.capture": "screen", "input.mouse": "input", "input.keyboard": "input", "shell.exec": "shell",
  "file.read": "files", "file.write": "files", "file.list": "files", "file.stat": "files", "file.delete": "files",
  "app.launch": "apps", "browser.open": "browser", "browser.navigate": "browser", "browser.evaluate": "browser",
  "browser.screenshot": "browser", "clipboard.read": "clipboard", "clipboard.write": "clipboard",
};
const MAX_OUTPUT = 1024 * 1024;
const MAX_FILE = 10 * 1024 * 1024;
const IS_WIN = process.platform === "win32";
const PLATFORM = IS_WIN ? "windows" : process.platform === "darwin" ? "darwin" : "linux";

// ------------------------------------------------------------------ configuration

export function configDir() {
  if (process.env.AVRAXE_CONNECTOR_HOME) return process.env.AVRAXE_CONNECTOR_HOME;
  if (IS_WIN) return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "AvraxeConnector");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "avraxe-connector");
}
const file = (name) => path.join(configDir(), name);
const log = (msg, fields = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }));

function loadConfig() {
  if (!existsSync(file("config.json"))) throw new Error(`Not enrolled (no ${file("config.json")}); run: avraxe-connector enroll --server URL --code CODE`);
  return JSON.parse(readFileSync(file("config.json"), "utf8"));
}
function saveConfig(cfg) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(file("config.json"), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}
function localAudit(entry) {
  try { appendFileSync(file("audit.log"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 }); } catch { /* audit is best effort locally; the server keeps the authoritative record */ }
}

// ------------------------------------------------------------------ signed transport

let lastTs = 0;
function nextTimestamp() { lastTs = Math.max(Date.now(), lastTs + 1); return String(lastTs); }

export function signingPayload(method, urlPath, ts, body) {
  return `${PROTOCOL}\n${method}\n${urlPath}\n${ts}\n${createHash("sha256").update(body).digest("hex")}`;
}

class LinkError extends Error {
  constructor(status, code, message, body) { super(message); this.status = status; this.code = code; this.body = body; }
}

async function call(cfg, key, urlPath, payload, { timeoutMs = 60_000, signal } = {}) {
  const body = JSON.stringify(payload ?? {});
  const ts = nextTimestamp();
  const headers = { "content-type": "application/json", "user-agent": `avraxe-connector/${VERSION}` };
  if (key) {
    headers["x-avraxe-device"] = cfg.deviceId;
    headers["x-avraxe-timestamp"] = ts;
    headers["x-avraxe-signature"] = sign(null, Buffer.from(signingPayload("POST", urlPath, ts, body)), key).toString("base64");
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await fetch(new URL(urlPath, cfg.server), { method: "POST", headers, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text.slice(0, 200) }; }
  if (!res.ok) throw new LinkError(res.status, json.code ?? "HTTP_" + res.status, json.error ?? res.statusText, json);
  return json;
}

// ------------------------------------------------------------------ process helpers

function run(cmd, args, { input, timeoutMs = 30_000, cwd, env, maxOutput = MAX_OUTPUT, binary = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, windowsHide: true });
    const out = [], err = [];
    let outLen = 0, errLen = 0, truncated = false, timedOut = false;
    child.stdout.on("data", (d) => { if (outLen < maxOutput) { out.push(d); outLen += d.length; } else truncated = true; });
    child.stderr.on("data", (d) => { if (errLen < 64 * 1024) { err.push(d); errLen += d.length; } });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, stdout: binary ? Buffer.alloc(0) : "", stderr: String(e.message), timedOut, truncated }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).subarray(0, maxOutput);
      resolve({ code, stdout: binary ? stdout : stdout.toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut, truncated });
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}
function killTree(child) {
  if (IS_WIN) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
}
const which = (name) => new Promise((resolve) => {
  execFile(IS_WIN ? "where" : "sh", IS_WIN ? [name] : ["-c", `command -v "${name}"`], { windowsHide: true }, (e, out) => resolve(e ? null : String(out).split(/\r?\n/)[0].trim() || null));
});
async function firstTool(names) { for (const n of names) { const p = await which(n); if (p) return { name: n, path: p }; } return null; }
const ps = (script, opts = {}) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"], { ...opts, input: script });
const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";

function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
function need(cond, msg) { if (!cond) throw new Error(msg); }
const num = (v, label) => { need(Number.isFinite(Number(v)), `${label} must be a number`); return Math.round(Number(v)); };

// ------------------------------------------------------------------ platform backends

export async function discover() {
  const session = IS_WIN ? "windows" : process.env.WAYLAND_DISPLAY ? "wayland" : process.env.DISPLAY ? "x11" : "none";
  const tools = {};
  if (!IS_WIN) {
    tools.screenshot = session === "wayland" ? await firstTool(["grim"]) : await firstTool(["import", "scrot", "gnome-screenshot"]);
    tools.input = session === "wayland" ? await firstTool(["ydotool"]) : await firstTool(["xdotool"]);
    tools.clipboard = session === "wayland" ? await firstTool(["wl-copy"]) : await firstTool(["xclip", "xsel"]);
    tools.opener = await firstTool(["xdg-open", "gio"]);
  } else {
    tools.powershell = await firstTool(["powershell.exe"]);
  }
  tools.browser = await findBrowser();
  const has = (k) => IS_WIN ? !!tools.powershell : !!tools[k];
  return {
    platform: PLATFORM, session, hostname: os.hostname(), arch: process.arch, release: os.release(), node: process.version,
    actions: Object.fromEntries(Object.keys(ACTION_GRANT).map((a) => [a, {
      "screen.capture": has("screenshot"), "input.mouse": has("input"), "input.keyboard": has("input"),
      "clipboard.read": has("clipboard"), "clipboard.write": has("clipboard"),
      "browser.navigate": !!tools.browser, "browser.evaluate": !!tools.browser, "browser.screenshot": !!tools.browser,
      "browser.open": IS_WIN || !!tools.opener, "app.launch": true,
    }[a] ?? true])),
    tools: Object.fromEntries(Object.entries(tools).map(([k, v]) => [k, v?.name ?? null])),
  };
}

async function findBrowser() {
  if (process.env.AVRAXE_CONNECTOR_BROWSER) return { name: "custom", path: process.env.AVRAXE_CONNECTOR_BROWSER };
  if (IS_WIN) {
    for (const p of [
      path.join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    ]) if (existsSync(p)) return { name: path.basename(p), path: p };
    return null;
  }
  return firstTool(["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"]);
}

const WIN_INPUT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class AvxInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[void][AvxInput]::SetProcessDPIAware()
`;
const WIN_SCREENSHOT = `
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$ms = New-Object System.IO.MemoryStream; $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($ms.ToArray())`;
// Windows mouse script for one action (pure, so it can be parse-checked off Windows).
export function winMouseScript(action, button, hasPos, x, y, count, amount) {
  const [down, up] = WIN_BUTTON[button];
  let body = hasPos ? `[void][AvxInput]::SetCursorPos(${x}, ${y})\n` : "";
  if (action === "click") body += `1..${count} | % { [AvxInput]::mouse_event(${down},0,0,0,[UIntPtr]::Zero); [AvxInput]::mouse_event(${up},0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 40 }\n`;
  if (action === "down") body += `[AvxInput]::mouse_event(${down},0,0,0,[UIntPtr]::Zero)\n`;
  if (action === "up") body += `[AvxInput]::mouse_event(${up},0,0,0,[UIntPtr]::Zero)\n`;
  if (action === "scroll") body += `[AvxInput]::mouse_event(0x0800,0,0,${-120 * amount},[UIntPtr]::Zero)\n`;
  return WIN_INPUT + body;
}
/** Every PowerShell script the Windows backend sends, for parse checks on any OS. */
export function windowsScriptSamples() {
  return {
    screenshot: WIN_INPUT + WIN_SCREENSHOT,
    click: winMouseScript("click", "left", true, 10, 20, 2, 1),
    scroll: winMouseScript("scroll", "left", false, 0, 0, 1, 3),
    drag: winMouseScript("down", "right", true, 1, 1, 1, 1) + winMouseScript("up", "right", true, 5, 5, 1, 1),
    type: `${WIN_INPUT}[System.Windows.Forms.SendKeys]::SendWait(${psQuote(sendKeysEscape("it's 100% {ok} (a+b)^2 ~\nnext"))})`,
    combo: `${WIN_INPUT}[System.Windows.Forms.SendKeys]::SendWait(${psQuote(["ctrl+shift+esc", "alt+f4", "f5", "enter"].map(sendKeysCombo).join(""))})`,
    clipboardWrite: `Set-Clipboard -Value ${psQuote("it's here")}`,
    clipboardRead: "Get-Clipboard -Raw",
  };
}
export { sendKeysEscape, sendKeysCombo };
const WIN_BUTTON = { left: [0x0002, 0x0004], right: [0x0008, 0x0010], middle: [0x0020, 0x0040] };
const X_BUTTON = { left: 1, middle: 2, right: 3 };
const YDO_BUTTON = { left: "0xC0", right: "0xC1", middle: "0xC2" };

function sendKeysEscape(text) { return String(text).replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`).replace(/\r?\n/g, "{ENTER}"); }
function sendKeysCombo(combo) {
  const mods = { ctrl: "^", control: "^", alt: "%", shift: "+" };
  const named = { enter: "{ENTER}", return: "{ENTER}", tab: "{TAB}", esc: "{ESC}", escape: "{ESC}", backspace: "{BACKSPACE}", delete: "{DELETE}",
    up: "{UP}", down: "{DOWN}", left: "{LEFT}", right: "{RIGHT}", home: "{HOME}", end: "{END}", pageup: "{PGUP}", pagedown: "{PGDN}", space: " " };
  const parts = String(combo).toLowerCase().split("+");
  const key = parts.pop();
  need(!parts.some((p) => p === "super" || p === "win"), "the Windows key cannot be sent with SendKeys");
  return parts.map((m) => mods[m] ?? "").join("") + (named[key] ?? (/^f\d{1,2}$/.test(key) ? `{${key.toUpperCase()}}` : sendKeysEscape(key)));
}

async function screenCapture(caps) {
  let png;
  if (IS_WIN) {
    const r = await ps(WIN_INPUT + WIN_SCREENSHOT, { timeoutMs: 30_000, maxOutput: 64 * 1024 * 1024 });
    need(r.code === 0, `screenshot failed: ${r.stderr.trim().slice(0, 300)}`);
    png = Buffer.from(r.stdout.trim(), "base64");
  } else {
    const tool = caps.toolsRaw.screenshot;
    need(tool, `no screenshot tool for session ${caps.session} (install ${caps.session === "wayland" ? "grim" : "imagemagick or scrot"})`);
    if (tool.name === "import") png = (await run("import", ["-window", "root", "png:-"], { binary: true, maxOutput: 64 * 1024 * 1024 })).stdout;
    else if (tool.name === "grim") png = (await run("grim", ["-"], { binary: true, maxOutput: 64 * 1024 * 1024 })).stdout;
    else {
      const tmp = path.join(os.tmpdir(), `avx-shot-${process.pid}-${Date.now()}.png`);
      await run(tool.name, tool.name === "scrot" ? ["-o", tmp] : ["-f", tmp]);
      png = await fs.readFile(tmp).finally(() => fs.rm(tmp, { force: true }));
    }
  }
  const size = pngSize(png);
  need(size, "screenshot tool returned no PNG");
  return { format: "png", ...size, bytes: png.length, data: png.toString("base64") };
}

async function mouse(caps, a) {
  const action = a.action ?? "click";
  need(["move", "click", "down", "up", "scroll"].includes(action), "action must be move, click, down, up or scroll");
  const button = a.button ?? "left";
  need(button in X_BUTTON, "button must be left, right or middle");
  const hasPos = a.x !== undefined && a.y !== undefined;
  const x = hasPos ? num(a.x, "x") : 0, y = hasPos ? num(a.y, "y") : 0;
  const count = Math.min(Math.max(num(a.count ?? 1, "count"), 1), 20);
  if (IS_WIN) {
    const r = await ps(winMouseScript(action, button, hasPos, x, y, count, num(a.amount ?? 1, "amount")));
    need(r.code === 0, r.stderr.trim().slice(0, 300));
    return { done: action };
  }
  const tool = caps.toolsRaw.input;
  need(tool, `no input tool for session ${caps.session} (install ${caps.session === "wayland" ? "ydotool" : "xdotool"})`);
  let r;
  if (tool.name === "xdotool") {
    const args = hasPos ? ["mousemove", "--sync", String(x), String(y)] : [];
    if (action === "click") args.push("click", "--repeat", String(count), String(X_BUTTON[button]));
    if (action === "down") args.push("mousedown", String(X_BUTTON[button]));
    if (action === "up") args.push("mouseup", String(X_BUTTON[button]));
    if (action === "scroll") { const n = num(a.amount ?? 1, "amount"); args.push("click", "--repeat", String(Math.abs(n)), n > 0 ? "5" : "4"); }
    need(args.length, "nothing to do");
    r = await run("xdotool", args);
  } else {
    if (hasPos) r = await run("ydotool", ["mousemove", "--absolute", "-x", String(x), "-y", String(y)]);
    if (action === "click") for (let i = 0; i < count; i++) r = await run("ydotool", ["click", YDO_BUTTON[button]]);
    if (action === "scroll") r = await run("ydotool", ["mousemove", "--wheel", "-x", "0", "-y", String(-num(a.amount ?? 1, "amount"))]);
    need(r, `${action} is not supported with ydotool`);
  }
  need(r.code === 0, `${tool.name} failed: ${r.stderr.trim().slice(0, 300)}`);
  return { done: action };
}

async function keyboard(caps, a) {
  const action = a.action ?? (a.text !== undefined ? "type" : "key");
  need(action === "type" ? typeof a.text === "string" : typeof a.keys === "string", action === "type" ? "text is required" : "keys is required (e.g. ctrl+c)");
  need(String(a.text ?? a.keys).length <= 10_000, "text too long");
  if (IS_WIN) {
    const seq = action === "type" ? sendKeysEscape(a.text) : String(a.keys).split(/\s+/).map(sendKeysCombo).join("");
    const r = await ps(`${WIN_INPUT}[System.Windows.Forms.SendKeys]::SendWait(${psQuote(seq)})`);
    need(r.code === 0, r.stderr.trim().slice(0, 300));
    return { done: action };
  }
  const tool = caps.toolsRaw.input;
  need(tool, `no input tool for session ${caps.session}`);
  const r = tool.name === "xdotool"
    ? await run("xdotool", action === "type" ? ["type", "--delay", "8", "--", a.text] : ["key", "--", ...String(a.keys).split(/\s+/)], { timeoutMs: 120_000 })
    : await run("ydotool", action === "type" ? ["type", "--", a.text] : ["key", ...String(a.keys).split(/\s+/)], { timeoutMs: 120_000 });
  need(r.code === 0, `${tool.name} failed: ${r.stderr.trim().slice(0, 300)}`);
  return { done: action };
}

async function clipboard(caps, write, a) {
  if (IS_WIN) {
    const r = write ? await ps(`Set-Clipboard -Value ${psQuote(a.text ?? "")}`) : await ps("Get-Clipboard -Raw");
    need(r.code === 0, r.stderr.trim().slice(0, 300));
    return write ? { written: (a.text ?? "").length } : { text: r.stdout.replace(/\r?\n$/, "") };
  }
  const tool = caps.toolsRaw.clipboard;
  need(tool, `no clipboard tool for session ${caps.session}`);
  if (write) need(typeof a.text === "string", "text is required");
  const cmd = {
    xclip: write ? ["xclip", ["-selection", "clipboard", "-i"]] : ["xclip", ["-selection", "clipboard", "-o"]],
    xsel: write ? ["xsel", ["--clipboard", "--input"]] : ["xsel", ["--clipboard", "--output"]],
    "wl-copy": write ? ["wl-copy", []] : ["wl-paste", ["--no-newline"]],
  }[tool.name];
  if (write) {
    // xclip keeps serving the selection in the background; do not wait for it to exit.
    const child = spawn(cmd[0], cmd[1], { stdio: ["pipe", "ignore", "ignore"], detached: true });
    child.stdin.end(a.text); child.unref();
    await new Promise((r) => setTimeout(r, 150));
    return { written: a.text.length };
  }
  const r = await run(cmd[0], cmd[1], { timeoutMs: 5000 });
  need(r.code === 0, `${cmd[0]} failed: ${r.stderr.trim().slice(0, 200) || "clipboard empty"}`);
  return { text: r.stdout };
}

async function shellExec(a, timeoutMs) {
  need(typeof a.command === "string" && a.command.length > 0 && a.command.length <= 100_000, "command is required");
  const t = Math.min(num(a.timeoutMs ?? timeoutMs - 2000, "timeoutMs"), timeoutMs - 1000);
  const env = a.env && typeof a.env === "object" ? Object.fromEntries(Object.entries(a.env).map(([k, v]) => [k, String(v)])) : undefined;
  const started = Date.now();
  const r = IS_WIN
    ? await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", a.command], { cwd: a.cwd, timeoutMs: t, env })
    : await runDetachedGroup("/bin/bash", ["-lc", a.command], { cwd: a.cwd, timeoutMs: t, env });
  return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, truncated: r.truncated, durationMs: Date.now() - started };
}
// On POSIX, run the shell in its own process group so a timeout kills everything it started.
function runDetachedGroup(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ? { ...process.env, ...opts.env } : process.env, detached: true });
    const out = [], err = []; let outLen = 0, errLen = 0, truncated = false, timedOut = false;
    child.stdout.on("data", (d) => { if (outLen < MAX_OUTPUT) { out.push(d); outLen += d.length; } else truncated = true; });
    child.stderr.on("data", (d) => { if (errLen < MAX_OUTPUT) { err.push(d); errLen += d.length; } else truncated = true; });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, opts.timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, stdout: "", stderr: e.message, timedOut, truncated }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(out).toString("utf8").slice(0, MAX_OUTPUT), stderr: Buffer.concat(err).toString("utf8").slice(0, MAX_OUTPUT), timedOut, truncated }); });
    child.stdin.end();
  });
}

// File access is confined to the configured roots (default: the user's home directory).
async function confined(cfg, p) {
  need(typeof p === "string" && p.length > 0, "path is required");
  const roots = (cfg.fileRoots?.length ? cfg.fileRoots : [os.homedir()]).map((r) => path.resolve(r));
  const abs = path.resolve(roots[0], p);
  // Resolve symlinks of the deepest existing ancestor so a link cannot point outside a root.
  let probe = abs, rest = "";
  while (!existsSync(probe) && path.dirname(probe) !== probe) { rest = path.join(path.basename(probe), rest); probe = path.dirname(probe); }
  const real = path.join(await fs.realpath(probe), rest);
  const realRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
  const inside = realRoots.some((r) => { const rel = path.relative(r, real); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); });
  need(inside, `path is outside the allowed roots (${roots.join(", ")})`);
  return real;
}
async function files(cfg, action, a) {
  const p = await confined(cfg, a.path);
  if (action === "file.stat") {
    const s = await fs.stat(p);
    return { path: p, type: s.isDirectory() ? "directory" : s.isFile() ? "file" : "other", size: s.size, modified: s.mtime.toISOString() };
  }
  if (action === "file.list") {
    const entries = await fs.readdir(p, { withFileTypes: true });
    return { path: p, entries: entries.slice(0, 2000).map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : e.isFile() ? "file" : "other" })), truncated: entries.length > 2000 };
  }
  if (action === "file.read") {
    const s = await fs.stat(p);
    need(s.isFile(), "not a file");
    need(s.size <= MAX_FILE, `file is larger than ${MAX_FILE} bytes`);
    const data = await fs.readFile(p);
    return a.encoding === "base64" ? { path: p, encoding: "base64", data: data.toString("base64"), size: data.length } : { path: p, encoding: "utf8", data: data.toString("utf8"), size: data.length };
  }
  if (action === "file.write") {
    need(typeof a.data === "string", "data is required");
    const data = a.encoding === "base64" ? Buffer.from(a.data, "base64") : Buffer.from(a.data, "utf8");
    need(data.length <= MAX_FILE, "data too large");
    if (a.mkdirs) await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, data, { flag: a.overwrite === false ? "wx" : "w" });
    return { path: p, size: data.length };
  }
  if (action === "file.delete") {
    const s = await fs.stat(p);
    need(!s.isDirectory() || a.recursive === true, "path is a directory; pass recursive: true");
    await fs.rm(p, { recursive: a.recursive === true });
    return { path: p, deleted: true };
  }
}

async function appLaunch(a) {
  need(typeof a.command === "string" && a.command, "command is required (an executable or a path)");
  const args = Array.isArray(a.args) ? a.args.map(String) : [];
  const child = spawn(a.command, args, { cwd: a.cwd, detached: true, stdio: "ignore", windowsHide: false });
  await new Promise((resolve, reject) => { child.once("error", reject); child.once("spawn", resolve); });
  child.unref();
  return { pid: child.pid };
}

async function openUrl(caps, a) {
  need(typeof a.url === "string" && /^(https?|file):/i.test(a.url), "url must be http(s) or file");
  if (IS_WIN) spawn("cmd.exe", ["/c", "start", "", a.url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  else { need(caps.toolsRaw.opener, "no xdg-open"); spawn(caps.toolsRaw.opener.name, caps.toolsRaw.opener.name === "gio" ? ["open", a.url] : [a.url], { detached: true, stdio: "ignore" }).unref(); }
  return { opened: a.url };
}

// A dedicated Chromium profile driven over the DevTools protocol (loopback only).
class Browser {
  constructor(cfg, caps) { this.cfg = cfg; this.caps = caps; this.ws = null; this.seq = 0; this.pending = new Map(); this.events = []; }
  async ensure() {
    if (this.ws && this.ws.readyState === 1) return;
    const exe = this.caps.toolsRaw.browser;
    need(exe, "no Chromium-family browser found (set AVRAXE_CONNECTOR_BROWSER)");
    const profile = path.join(configDir(), "browser-profile");
    mkdirSync(profile, { recursive: true });
    rmSync(path.join(profile, "DevToolsActivePort"), { force: true });
    const args = ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"];
    if (process.getuid?.() === 0) args.unshift("--no-sandbox");
    if (this.cfg.browserHeadless) args.unshift("--headless=new");
    this.proc = spawn(exe.path, args, { detached: !IS_WIN, stdio: "ignore" });
    this.proc.unref();
    let port;
    for (let i = 0; i < 100 && !port; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try { port = readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0].trim(); } catch { /* not yet */ }
    }
    need(port, "browser did not start");
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === "page");
    need(page, "no page target");
    this.ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = () => reject(new Error("DevTools connection failed")); });
    this.ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id && this.pending.has(msg.id)) { const p = this.pending.get(msg.id); this.pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
      else if (msg.method) this.events.push(msg.method);
    };
    this.ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error("browser closed")); this.pending.clear(); this.ws = null; };
    await this.send("Page.enable");
  }
  send(method, params = {}, timeoutMs = 30_000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async navigate(a) {
    need(typeof a.url === "string" && /^(https?|data|about|file):/i.test(a.url), "url must be http(s), data, file or about");
    await this.ensure();
    this.events = [];
    const r = await this.send("Page.navigate", { url: a.url });
    need(!r.errorText, `navigation failed: ${r.errorText}`);
    for (let i = 0; i < 100 && !this.events.includes("Page.loadEventFired"); i++) await new Promise((x) => setTimeout(x, 100));
    const info = await this.send("Runtime.evaluate", { expression: "({title: document.title, url: location.href})", returnByValue: true });
    return info.result.value;
  }
  async evaluate(a) {
    need(typeof a.expression === "string" && a.expression.length <= 100_000, "expression is required");
    await this.ensure();
    const r = await this.send("Runtime.evaluate", { expression: a.expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`script error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return { value: r.result.value ?? null, type: r.result.type };
  }
  async screenshot() {
    await this.ensure();
    const r = await this.send("Page.captureScreenshot", { format: "png" });
    const png = Buffer.from(r.data, "base64");
    return { format: "png", ...pngSize(png), bytes: png.length, data: r.data };
  }
  close() { try { this.ws?.close(); } catch { /* ignore */ } try { if (this.proc) killTree(this.proc); } catch { /* ignore */ } }
}

// ------------------------------------------------------------------ dispatcher

export async function execute(cfg, caps, browser, cmd) {
  const grant = ACTION_GRANT[cmd.action];
  need(grant, `unknown action ${cmd.action}`);
  const local = new Set(["info", ...(cfg.localGrants ?? [])]);
  if (!local.has(grant)) throw Object.assign(new Error(`"${grant}" is not allowed on this device (local grants: ${[...local].join(", ")})`), { code: "LOCAL_GRANT_DENIED" });
  const a = cmd.args ?? {};
  switch (cmd.action) {
    case "system.info": return { ...caps.public, localGrants: [...local], connectorVersion: VERSION, uptimeSec: Math.round(os.uptime()) };
    case "screen.capture": return screenCapture(caps);
    case "input.mouse": return mouse(caps, a);
    case "input.keyboard": return keyboard(caps, a);
    case "clipboard.read": return clipboard(caps, false, a);
    case "clipboard.write": return clipboard(caps, true, a);
    case "shell.exec": return shellExec(a, cmd.timeoutMs);
    case "app.launch": return appLaunch(a);
    case "browser.open": return openUrl(caps, a);
    case "browser.navigate": return browser.navigate(a);
    case "browser.evaluate": return browser.evaluate(a);
    case "browser.screenshot": return browser.screenshot();
    default: return files(cfg, cmd.action, a);
  }
}

// ------------------------------------------------------------------ commands

function arg(argv, name) { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; }

async function enroll(argv) {
  const server = arg(argv, "server") ?? process.env.AVRAXE_SERVER;
  const code = arg(argv, "code") ?? process.env.AVRAXE_ENROLL_CODE;
  need(server && code, "usage: avraxe-connector enroll --server URL --code CODE [--allow a,b] [--roots dir1,dir2]");
  const url = new URL(server);
  need(url.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || process.env.AVRAXE_CONNECTOR_ALLOW_HTTP === "1",
    "the server must use https (plain http only for localhost)");
  if (existsSync(file("config.json"))) throw new Error(`Already enrolled (${file("config.json")}); remove that directory to enrol again`);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const caps = await discover();
  const res = await call({ server: url.toString() }, null, "/api/device-link/enroll", {
    code, platform: PLATFORM, hostname: os.hostname(), connectorVersion: VERSION, capabilities: caps,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  });
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(file("device.key"), privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  if (!IS_WIN) chmodSync(file("device.key"), 0o600);
  const allow = arg(argv, "allow");
  const localGrants = allow ? allow.split(",").map((s) => s.trim()).filter((g) => GRANTS.includes(g)) : res.grants;
  saveConfig({ server: url.toString(), deviceId: res.deviceId, name: res.name, fingerprint: res.fingerprint, localGrants,
    fileRoots: arg(argv, "roots") ? arg(argv, "roots").split(",") : [os.homedir()], enrolledAt: new Date().toISOString() });
  rmSync(file("DISABLED"), { force: true });
  console.log(`Enrolled as "${res.name}" (${res.deviceId}), key fingerprint ${res.fingerprint}`);
  console.log(`Server grants: ${res.grants.join(", ")}; allowed here: ${localGrants.join(", ")}`);
}

async function serve() {
  const cfg = loadConfig();
  const key = createPrivateKey(readFileSync(file("device.key")));
  const isDisabled = () => existsSync(file("DISABLED"));
  if (isDisabled()) { console.error(`Disabled by its owner (${file("DISABLED")}). Run "avraxe-connector enable" to allow connections again.`); process.exit(3); }
  writeFileSync(file("connector.pid"), String(process.pid), { mode: 0o600 });
  const capsPublic = await discover();
  const toolsRaw = {};
  if (!IS_WIN) {
    toolsRaw.screenshot = capsPublic.session === "wayland" ? await firstTool(["grim"]) : await firstTool(["import", "scrot", "gnome-screenshot"]);
    toolsRaw.input = capsPublic.session === "wayland" ? await firstTool(["ydotool"]) : await firstTool(["xdotool"]);
    toolsRaw.clipboard = capsPublic.session === "wayland" ? await firstTool(["wl-copy"]) : await firstTool(["xclip", "xsel"]);
    toolsRaw.opener = await firstTool(["xdg-open", "gio"]);
  }
  toolsRaw.browser = await findBrowser();
  const caps = { public: capsPublic, toolsRaw, session: capsPublic.session };
  const browser = new Browser(cfg, caps);
  const controller = new AbortController();
  let stopping = false, active = 0, backoff = 1000, announced = false;
  const stop = (why, code = 0) => {
    if (stopping) return; stopping = true;
    log("stopping", { why }); localAudit({ event: "stopped", why });
    controller.abort(); browser.close();
    rmSync(file("connector.pid"), { force: true });
    setTimeout(() => process.exit(code), 200).unref();
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  // The owner's local stop works even while a command is running.
  const watcher = setInterval(() => { if (isDisabled()) stop("disabled locally"); }, 1000);
  watcher.unref();

  const report = async (cmd, outcome) => {
    for (let attempt = 0; attempt < 6 && !stopping; attempt++) {
      try { await call(cfg, key, `/api/device-link/commands/${cmd.id}/result`, outcome, { timeoutMs: 120_000 }); return; }
      catch (e) {
        if (e instanceof LinkError && e.status === 409) return; // already final (cancelled or expired)
        if (e instanceof LinkError && e.status === 413) { outcome = { ok: false, error: "result too large to return" }; continue; }
        if (e instanceof LinkError && e.status === 410) return stop("revoked by owner");
        await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** attempt, 15_000)));
      }
    }
  };
  const handle = async (cmd) => {
    active++;
    const started = Date.now();
    let outcome;
    try {
      const timer = new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${cmd.timeoutMs} ms`)), cmd.timeoutMs).unref());
      outcome = { ok: true, result: await Promise.race([execute(cfg, caps, browser, cmd), timer]) };
    } catch (e) {
      outcome = { ok: false, error: String(e?.message ?? e).slice(0, 2000), code: e?.code };
    }
    outcome.durationMs = Date.now() - started;
    localAudit({ command: cmd.id, action: cmd.action, ok: outcome.ok, ms: outcome.durationMs, ...(outcome.ok ? {} : { error: outcome.error.slice(0, 200) }) });
    await report(cmd, outcome);
    active--;
  };

  log("connector starting", { server: cfg.server, deviceId: cfg.deviceId, version: VERSION, session: caps.session, localGrants: cfg.localGrants });
  while (!stopping) {
    try {
      const body = { waitMs: announced ? 25_000 : 0, ...(announced ? {} : { capabilities: { ...capsPublic, localGrants: cfg.localGrants }, connectorVersion: VERSION }) };
      const res = await call(cfg, key, "/api/device-link/poll", body, { timeoutMs: 40_000, signal: controller.signal });
      if (!announced) { announced = true; log("connected"); localAudit({ event: "connected" }); call(cfg, key, "/api/device-link/events", { event: "connector.connected", detail: { version: VERSION } }).catch(() => {}); }
      backoff = 1000;
      if (res.terminate) { writeFileSync(file("DISABLED"), "revoked by owner\n"); stop("revoked by owner"); break; }
      for (const cmd of res.commands ?? []) {
        if (active >= 4) await new Promise((r) => setTimeout(r, 200));
        handle(cmd);
      }
    } catch (e) {
      if (stopping) break;
      if (e instanceof LinkError && e.status === 410) { writeFileSync(file("DISABLED"), "revoked by owner\n"); stop("revoked by owner"); break; }
      if (e instanceof LinkError && e.code === "DEVICE_REPLAY") continue;
      if (e instanceof LinkError && e.status === 401 && e.code !== "DEVICE_CLOCK_SKEW") { log("rejected by server", { code: e.code, error: e.message }); stop("credentials rejected", 4); break; }
      announced = false;
      log("connection problem; retrying", { error: e.message, code: e.code, inMs: backoff });
      await new Promise((r) => setTimeout(r, backoff + Math.random() * 500));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}

async function main(argv) {
  const cmd = argv[0];
  if (cmd === "enroll") return enroll(argv.slice(1));
  if (cmd === "run") return serve();
  if (cmd === "status") {
    const cfg = loadConfig();
    let pid = null; try { pid = Number(readFileSync(file("connector.pid"), "utf8")); process.kill(pid, 0); } catch { pid = null; }
    console.log(JSON.stringify({ ...cfg, running: !!pid, pid, disabled: existsSync(file("DISABLED")), configDir: configDir(), capabilities: await discover() }, null, 2));
    return;
  }
  if (cmd === "grants") {
    const cfg = loadConfig();
    if (argv[1] === "set") {
      const list = (argv[2] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      for (const g of list) need(GRANTS.includes(g), `unknown grant ${g}; known: ${GRANTS.join(", ")}`);
      cfg.localGrants = list; saveConfig(cfg); localAudit({ event: "local-grants", grants: list });
      console.log(`Allowed here: ${["info", ...list.filter((g) => g !== "info")].join(", ")} (restart the connector to apply)`);
    } else console.log((cfg.localGrants ?? []).join(","));
    return;
  }
  if (cmd === "disconnect") {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(file("DISABLED"), `disconnected locally ${new Date().toISOString()}\n`, { mode: 0o600 });
    localAudit({ event: "disconnect" });
    try { const pid = Number(readFileSync(file("connector.pid"), "utf8")); process.kill(pid, "SIGTERM"); console.log(`Stopped connector (pid ${pid}); it stays disabled until "avraxe-connector enable".`); }
    catch { console.log("Connector disabled (it was not running)."); }
    return;
  }
  if (cmd === "enable") { rmSync(file("DISABLED"), { force: true }); localAudit({ event: "enable" }); console.log("Enabled; start it with: avraxe-connector run"); return; }
  if (cmd === "version") return console.log(VERSION);
  console.log("usage: avraxe-connector enroll|run|status|grants [set a,b]|disconnect|enable|version");
  process.exit(cmd ? 2 : 0);
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (invokedDirectly) main(process.argv.slice(2)).catch((e) => { console.error(e.message ?? e); process.exit(1); });
