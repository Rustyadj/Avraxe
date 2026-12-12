# Desktop connectors (contract v1: `avraxe-device-v1`)

Avraxe operates owner-authorized Windows and Linux computers through a small connector
that runs in the user's desktop session. Execution infrastructure owns the connector, the
device link and this contract; intelligence and orchestration consume it through the owner
API below (or a kernel capability built on it). Changes to anything marked **contract**
need a new protocol version.

## Model

| Property | How |
|---|---|
| No listening ports on the device | The connector connects **out** over HTTPS (long-poll, 25 s). Nothing on the device accepts connections (Chromium's DevTools port binds 127.0.0.1 only, while `browser.*` is used). |
| Identity | Ed25519 key generated on the device at enrolment. Only the public key is sent; the private key (`device.key`, mode 0600) never leaves the device. |
| Request authentication (**contract**) | Headers `X-Avraxe-Device`, `X-Avraxe-Timestamp` (ms, 13 digits), `X-Avraxe-Signature` = Ed25519 over `avraxe-device-v1\n{METHOD}\n{path}\n{timestamp}\n{sha256hex(body)}`. Timestamp within ±2 min and **unique per device** (a primary key in Postgres, so a replay fails on every replica). Concurrent requests from one device are fine; the connector never reuses a timestamp. |
| Enrolment | Owner creates a one-time code (default 30 min, stored hashed). The device redeems it once. |
| Grants | Checked twice: the server refuses to queue a command without the tenant grant (403 `GRANT_REQUIRED`); the connector refuses to run one without its **local** grant (`LOCAL_GRANT_DENIED`), set by whoever controls the device. |
| Commands | Durable rows in `device_commands` (queued → delivered → succeeded/failed, or cancelled/expired). Any API replica can queue, deliver or finish a command, and a restart loses nothing. Commands expire `timeoutMs + 5 min` after queuing. |
| Audit | `device_audit` (append-only): enrolment, connect, every queue/delivery/outcome, grant changes, pause/resume/revoke. Argument *shapes* only: never file contents, typed text or screenshots. The connector also writes a local `audit.log`. |
| Owner stop | Server: `pause` (connected, receives nothing) or `revoke` (emergency termination: pending work cancelled, the key is dead, and the connector stops and disables itself). Device: `avraxe-connector disconnect` (or a `DISABLED` file in its config directory) stops it within 1 s and keeps it stopped until `enable`. |
| Recovery | Network errors back off from 1 s to 60 s with jitter. Results are retried. Systemd/Task Scheduler restart a crashed connector, but never one that was disabled (exit 3) or rejected (exit 4). |

## Grants and actions (**contract**)

| Grant | Actions | Arguments |
|---|---|---|
| `info` (always) | `system.info` | – (platform, session, tools found, local grants, version) |
| `screen` | `screen.capture` | – → `{format:"png", width, height, bytes, data(base64)}` |
| `input` | `input.mouse` | `action` move\|click\|down\|up\|scroll, `x`,`y`, `button` left\|right\|middle, `count`, `amount` |
|  | `input.keyboard` | `action:"type", text` or `action:"key", keys:"ctrl+shift+t"` (space-separated sequence) |
| `shell` | `shell.exec` | `command`, `cwd`, `env`, `timeoutMs` → `{exitCode, stdout, stderr, timedOut, truncated}` (bash -lc / PowerShell; 1 MiB output cap; the process group is killed on timeout) |
| `files` | `file.read` `file.write` `file.list` `file.stat` `file.delete` | `path` (relative to the first root, or absolute inside a root), `data`, `encoding` utf8\|base64, `mkdirs`, `overwrite`, `recursive`. Confined to the connector's `fileRoots` (default: the user's home directory), with symlinks resolved; 10 MiB per file |
| `apps` | `app.launch` | `command`, `args[]`, `cwd` → `{pid}` |
| `browser` | `browser.open` | `url` (default browser) |
|  | `browser.navigate` `browser.evaluate` `browser.screenshot` | `url` / `expression`. These use a dedicated Chromium-family profile driven over DevTools, separate from the user's own browser profile |
| `clipboard` | `clipboard.read` `clipboard.write` | `text` |

Platform backends: **Linux X11** (xdotool, ImageMagick `import`/scrot, xclip/xsel), **Linux
Wayland** (grim, ydotool, wl-clipboard), **Windows** (PowerShell: System.Drawing capture,
user32 `SetCursorPos`/`mouse_event`, `SendKeys`, `Get/Set-Clipboard`). `system.info`
reports which actions this device can actually perform.

## Owner API (bearer token)

| Method | Path | Who |
|---|---|---|
| POST | `/api/device-enrollments` `{name, grants[], ttlMinutes?}` → `{code, expiresAt}` (shown once) | owner |
| GET | `/api/devices`, `/api/devices/{id}` (includes `online`, `capabilities`) | read |
| PUT | `/api/devices/{id}/grants` `{grants[]}` (queued commands that lose their grant are cancelled) | owner |
| POST | `/api/devices/{id}/pause` · `/resume` · `/revoke` | owner |
| POST | `/api/devices/{id}/commands` `{action, args, timeoutMs?, waitMs?}` → command (200 when finished, 202 while queued/delivered) | write, tenant-wide |
| GET | `/api/device-commands/{id}?waitMs=` | read |
| GET | `/api/devices/{id}/audit?limit=` | read |
| GET | `/connector/avraxe-connector.mjs`, `/connector/install-linux.sh`, `/connector/install-windows.ps1` | public (code only) |

Agent-bound credentials cannot command devices (`requireTenantWide`). Letting an agent
act on a device should go through a kernel capability that names the device and the
action, so the owner authorizes it like any other operation.

## Device link (connector side, signed)

`POST /api/device-link/enroll` (code only), `POST /api/device-link/poll` `{waitMs, capabilities?, connectorVersion?}`
→ `{commands[], paused, grants}` or `{terminate:true}`; `POST /api/device-link/commands/{id}/result`
`{ok, result|error, durationMs}` (body up to 16 MiB); `POST /api/device-link/events` `{event:"connector.*", detail}`.
A revoked device gets **410** `{terminate:true}` on any request.

## Install and enrol

1. Owner: `POST /api/device-enrollments {"name":"Office PC","grants":["screen","input","files"]}`.
2. On the computer, as the desktop user (Node.js 22+ required):
   - Linux: `./install-linux.sh --server https://AVRAXE --code avxd_… [--allow screen,input] [--roots ~/work]`
     (systemd **user** service bound to the graphical session).
   - Windows: `powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Server https://AVRAXE -Code avxd_…`
     (a Scheduled Task at logon in the interactive session, plus an "Avraxe - Disconnect" desktop shortcut).
3. `avraxe-connector status` shows the device id, key fingerprint, local grants and detected tools.

The server URL must be HTTPS (plain HTTP only for localhost). **Avraxe is not publicly
reachable yet** (no domain, DNS, HTTPS or public auth route), so remote devices cannot connect
until that owner decision is made. Nothing in this design needs an inbound port on the device.

## Verification status

| What | Status |
|---|---|
| Server: enrolment, signatures, replay/skew/tamper, grants (server + local), pause/revoke, expiry, audit, cross-tenant isolation, reconnect after an API restart | `test/devices.test.ts` (real connector process vs. real API + Postgres) |
| GUI actions on Linux X11 | **Simulated desktop**: `test/e2e/desktop/acceptance.ts` drives Xvfb in Docker with real xdotool, ImageMagick, xclip, xterm and Chromium. Effects are verified independently (window exists, mouse location, typed command ran in xterm, ctrl+d closed it, clipboard visible to other X clients, DOM read back) |
| Windows backend and installer | **Syntax only**: every PowerShell script parses (pwsh) and the C# interop type compiles. **Not run on Windows.** |
| Linux installer | Enrolled and ran as a non-root user in a clean container (`--no-service`); unit file checked with `systemd-analyze verify`. A real desktop login session has not been tested. |
| Wayland backend, physical devices | **Not verified.** |
