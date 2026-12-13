// Desktop connectors: enrolment, signed device link, grants, commands and audit.
//
// Transport: the device connects out (HTTPS long-poll) and holds no listening port.
// Commands live in Postgres, so any API replica can queue, deliver or finish them and a
// replica restart loses nothing. Every device request is signed with the device's
// Ed25519 key over method, path, a timestamp and the body hash; each timestamp is
// accepted once per device (a unique key in Postgres), so a captured request cannot be
// replayed on any replica, while concurrent requests from one device still succeed. Contract: docs/DESKTOP_CONNECTORS.md.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { AppError, badRequest, conflict, notFound } from "../errors.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { text, uuid } from "../validate.ts";

/** Grant needed for each action. `info` is implied by enrolment. */
export const ACTIONS: Record<string, Grant> = {
  "system.info": "info",
  "screen.capture": "screen",
  "input.mouse": "input",
  "input.keyboard": "input",
  "shell.exec": "shell",
  "file.read": "files",
  "file.write": "files",
  "file.list": "files",
  "file.stat": "files",
  "file.delete": "files",
  "app.launch": "apps",
  "browser.open": "browser",
  "browser.navigate": "browser",
  "browser.evaluate": "browser",
  "browser.screenshot": "browser",
  "clipboard.read": "clipboard",
  "clipboard.write": "clipboard",
};
export const GRANTS = ["info", "screen", "input", "shell", "files", "apps", "browser", "clipboard"] as const;
export type Grant = (typeof GRANTS)[number];
export const PROTOCOL = "avraxe-device-v1";
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const CLOCK_SKEW_MS = 120_000;
const ONLINE_MS = 60_000;
const DELIVER_BATCH = 4;

export interface Device {
  id: string;
  tenant_id: string;
  name: string;
  fingerprint: string;
  platform: string;
  hostname: string;
  grants: string[];
  capabilities: Record<string, unknown>;
  status: "active" | "paused" | "revoked";
  connector_version: string;
  last_seen_at: Date | null;
  created_at: Date;
  revoked_at: Date | null;
}
const DEVICE_COLUMNS = `id, tenant_id, name, fingerprint, platform, hostname, grants, capabilities, status,
  connector_version, last_seen_at, created_at, revoked_at`;

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const publicDevice = (d: Device) => ({ ...d, online: d.status === "active" && !!d.last_seen_at && Date.now() - d.last_seen_at.getTime() < ONLINE_MS });

function grantList(value: unknown): Grant[] {
  if (!Array.isArray(value)) throw badRequest("grants must be an array");
  const out = new Set<Grant>(["info"]);
  for (const g of value) {
    if (!GRANTS.includes(g as Grant)) throw badRequest(`Unknown grant ${String(g)}; known: ${GRANTS.join(", ")}`);
    out.add(g as Grant);
  }
  return GRANTS.filter((g) => out.has(g));
}

function requireOwner(principal: Principal) {
  requireTenantWide(principal);
  requirePermission(principal, "admin");
}

export async function audit(q: Queryable, d: { tenantId: string; deviceId: string; principalId?: string | null; commandId?: string | null; event: string; detail?: Record<string, unknown> }) {
  await q.query(
    "INSERT INTO device_audit (tenant_id, device_id, principal_id, command_id, event, detail) VALUES ($1, $2, $3, $4, $5, $6)",
    [d.tenantId, d.deviceId, d.principalId ?? null, d.commandId ?? null, d.event, JSON.stringify(d.detail ?? {})],
  );
}

// ---------------------------------------------------------------- owner surface

/** Owner-only: a one-time enrolment code (returned once, stored hashed). */
export async function createEnrollment(db: Db, principal: Principal, input: Record<string, unknown>) {
  requireOwner(principal);
  const name = text(input.name, "Device name", 200);
  const grants = grantList(input.grants ?? []);
  const ttl = input.ttlMinutes === undefined ? 30 : Number(input.ttlMinutes);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) throw badRequest("ttlMinutes must be an integer from 1 to 1440");
  const code = "avxd_" + randomBytes(24).toString("base64url");
  const { rows } = await db.query<{ id: string; expires_at: Date }>(
    `INSERT INTO device_enrollments (tenant_id, created_by, name, grants, code_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(mins => $6)) RETURNING id, expires_at`,
    [principal.tenantId, principal.principalId, name, grants, sha256(code), ttl],
  );
  return { enrollmentId: rows[0]!.id, name, grants, code, expiresAt: rows[0]!.expires_at };
}

export async function listDevices(db: Db, principal: Principal) {
  requireTenantWide(principal);
  requirePermission(principal, "read");
  const { rows } = await db.query<Device>(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE tenant_id = $1 ORDER BY created_at`, [principal.tenantId]);
  return rows.map(publicDevice);
}

async function loadDevice(q: Queryable, principal: Principal, id: string, lock = false) {
  const { rows } = await q.query<Device>(
    `SELECT ${DEVICE_COLUMNS} FROM devices WHERE tenant_id = $1 AND id = $2${lock ? " FOR UPDATE" : ""}`, [principal.tenantId, id]);
  if (!rows[0]) throw notFound("Device");
  return rows[0];
}

export async function getDevice(db: Db, principal: Principal, id: string) {
  requireTenantWide(principal);
  requirePermission(principal, "read");
  return publicDevice(await loadDevice(db, principal, id));
}

export async function setDeviceGrants(db: Db, principal: Principal, id: string, input: Record<string, unknown>) {
  requireOwner(principal);
  const grants = grantList(input.grants);
  return withTransaction(db, async (tx) => {
    const d = await loadDevice(tx, principal, id, true);
    if (d.status === "revoked") throw conflict("Device is revoked");
    await tx.query("UPDATE devices SET grants = $3 WHERE tenant_id = $1 AND id = $2", [principal.tenantId, id, grants]);
    // Queued commands that lost their grant never run.
    const dropped = await tx.query(
      `UPDATE device_commands SET status = 'cancelled', error = 'grant withdrawn', finished_at = clock_timestamp()
        WHERE device_id = $1 AND status = 'queued' AND NOT (split_part(action, '.', 1) = ANY($2))
        RETURNING id`, [id, grantsToPrefixes(grants)]);
    await audit(tx, { tenantId: principal.tenantId, deviceId: id, principalId: principal.principalId, event: "grants.changed", detail: { from: d.grants, to: grants, cancelled: dropped.rowCount } });
    return publicDevice({ ...d, grants });
  });
}

const delegatedActions = ["system.info", "screen.capture"];

export async function deviceAgentGrant(db: Db, principal: Principal, deviceId: string, agentId: string, input?: Record<string, unknown>) {
  requireOwner(principal);
  const actions = input?.actions;
  if (input && (!Array.isArray(actions) || actions.length > delegatedActions.length ||
      actions.some((action) => !delegatedActions.includes(action)))) throw badRequest("Select supported device observation actions");
  return withTransaction(db, async (tx) => {
    const device = await loadDevice(tx, principal, deviceId, Boolean(input));
    const scope = [principal.tenantId, deviceId, agentId];
    const agent = (await tx.query<{ enabled: boolean }>("SELECT enabled FROM agents WHERE tenant_id=$1 AND id=$2", [principal.tenantId, agentId])).rows[0];
    if (!agent) throw notFound("Agent");
    if (!input) {
      const grant = (await tx.query<{ actions: string[] }>(
        "SELECT actions FROM agent_device_grants WHERE tenant_id=$1 AND device_id=$2 AND agent_id=$3", scope)).rows[0];
      return { agentId, deviceId, actions: grant?.actions ?? [] };
    }
    const allowed = delegatedActions.filter((action) => (actions as string[]).includes(action));
    if (allowed.length) {
      if (device.status === "revoked" || !agent.enabled) throw conflict("The device or agent is unavailable");
      if (allowed.some((action) => !device.grants.includes(ACTIONS[action]!))) throw conflict("The device must allow each delegated action");
      await tx.query(`INSERT INTO agent_device_grants (tenant_id,device_id,agent_id,actions) VALUES ($1,$2,$3,$4)
        ON CONFLICT (tenant_id,device_id,agent_id) DO UPDATE SET actions=excluded.actions`, [...scope, allowed]);
    } else {
      await tx.query("DELETE FROM agent_device_grants WHERE tenant_id=$1 AND device_id=$2 AND agent_id=$3", scope);
    }
    const cancelled = await tx.query(`UPDATE device_commands c SET status='cancelled', error='agent grant withdrawn', finished_at=clock_timestamp()
      FROM principals p WHERE c.tenant_id=$1 AND c.device_id=$2 AND p.tenant_id=c.tenant_id AND p.id=c.principal_id
      AND p.agent_id=$3 AND c.status='queued' AND NOT(c.action=ANY($4))`, [...scope, allowed]);
    await audit(tx, { tenantId: principal.tenantId, deviceId, principalId: principal.principalId, event: "agent.grants_changed",
      detail: { agentId, actions: allowed, cancelled: cancelled.rowCount } });
    return { agentId, deviceId, actions: allowed };
  });
}

/** Action prefixes (before the dot) allowed by a grant list; each prefix belongs to exactly one grant. */
function grantsToPrefixes(grants: string[]): string[] {
  const prefixes = new Set<string>();
  for (const [action, grant] of Object.entries(ACTIONS)) if (grants.includes(grant)) prefixes.add(action.split(".")[0]!);
  return [...prefixes];
}

/**
 * pause: the device stays enrolled and connected but receives no commands.
 * revoke: emergency termination. Pending commands are cancelled, the key is dead, and
 * the connector is told to stop and disable itself on its next request.
 */
export async function setDeviceStatus(db: Db, principal: Principal, id: string, status: "active" | "paused" | "revoked") {
  requireOwner(principal);
  return withTransaction(db, async (tx) => {
    const d = await loadDevice(tx, principal, id, true);
    if (d.status === "revoked") throw conflict("Device is revoked; enrol it again");
    await tx.query(
      `UPDATE devices SET status = $3, revoked_at = CASE WHEN $3 = 'revoked' THEN clock_timestamp() END WHERE tenant_id = $1 AND id = $2`,
      [principal.tenantId, id, status]);
    let cancelled = 0;
    if (status !== "active") {
      const r = await tx.query(
        `UPDATE device_commands SET status = 'cancelled', error = $2, finished_at = clock_timestamp()
          WHERE device_id = $1 AND status IN ('queued'${status === "revoked" ? ", 'delivered'" : ""})`,
        [id, status === "revoked" ? "device revoked" : "device paused"]);
      cancelled = r.rowCount ?? 0;
    }
    await audit(tx, { tenantId: principal.tenantId, deviceId: id, principalId: principal.principalId, event: `device.${status === "active" ? "resumed" : status}`, detail: { cancelled } });
    return publicDevice({ ...d, status, revoked_at: status === "revoked" ? new Date() : null });
  });
}

export async function enqueueCommand(db: Db, principal: Principal, deviceId: string, input: Record<string, unknown>) {
  requirePermission(principal, "write");
  const action = text(input.action, "action", 64);
  const grant = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
  if (!grant) throw badRequest(`Unknown action ${action}; known: ${Object.keys(ACTIONS).join(", ")}`);
  const args = input.args === undefined ? {} : input.args;
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw badRequest("args must be an object");
  if (JSON.stringify(args).length > 4 * 1024 * 1024) throw new AppError(413, "PAYLOAD_TOO_LARGE", "args too large");
  const timeoutMs = input.timeoutMs === undefined ? 60_000 : Number(input.timeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) throw badRequest("timeoutMs must be 1000–600000");
  return withTransaction(db, async (tx) => {
    const d = await loadDevice(tx, principal, deviceId, true);
    if (d.status !== "active") throw new AppError(409, "DEVICE_NOT_ACTIVE", `Device is ${d.status}`);
    if (!d.grants.includes(grant)) throw new AppError(403, "GRANT_REQUIRED", `Device has no "${grant}" grant`, { grant });
    if (principal.agentId) {
      const permitted = await tx.query(`SELECT 1 FROM agent_device_grants g JOIN agents a
        ON a.tenant_id=g.tenant_id AND a.id=g.agent_id AND a.enabled
        WHERE g.tenant_id=$1 AND g.device_id=$2 AND g.agent_id=$3 AND $4=ANY(g.actions)`,
      [principal.tenantId, deviceId, principal.agentId, action]);
      if (!permitted.rowCount) throw new AppError(403, "GRANT_REQUIRED", "This agent has no grant for the device action");
    }
    // Queue lifetime: the command must be picked up and finished within its timeout plus a pickup window.
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO device_commands (tenant_id, device_id, principal_id, action, args, timeout_ms, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + make_interval(secs => $6::int / 1000.0 + 300)) RETURNING id`,
      [principal.tenantId, deviceId, principal.principalId, action, JSON.stringify(args), timeoutMs]);
    const id = rows[0]!.id;
    await audit(tx, { tenantId: principal.tenantId, deviceId, principalId: principal.principalId, commandId: id, event: "command.queued", detail: { action, args: summarize(args as Record<string, unknown>) } });
    return getCommand(tx, principal, id);
  });
}

/** Audit keeps the shape of arguments, never file contents or typed secrets in full. */
function summarize(args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") out[k] = ["content", "text", "data"].includes(k) ? `<${v.length} chars>` : v.slice(0, 200);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else out[k] = `<${Array.isArray(v) ? "array" : "object"}>`;
  }
  return out;
}

export interface Command {
  id: string; device_id: string; principal_id: string; action: string; args: Record<string, unknown>; status: string;
  result: unknown; error: string | null; timeout_ms: number; created_at: Date; delivered_at: Date | null; finished_at: Date | null; expires_at: Date;
}
const COMMAND_COLUMNS = "id, device_id, principal_id, action, args, status, result, error, timeout_ms, created_at, delivered_at, finished_at, expires_at";

export async function getCommand(q: Queryable, principal: Principal, id: string): Promise<Command> {
  requirePermission(principal, "read");
  await expireCommands(q);
  const { rows } = await q.query<Command>(`SELECT ${COMMAND_COLUMNS} FROM device_commands
    WHERE tenant_id=$1 AND id=$2 AND ($3::uuid IS NULL OR principal_id=$4)`,
  [principal.tenantId, id, principal.agentId ?? null, principal.principalId]);
  if (!rows[0]) throw notFound("Command");
  return rows[0];
}

export async function awaitCommand(db: Db, principal: Principal, id: string, waitMs: number): Promise<Command> {
  const deadline = Date.now() + Math.min(Math.max(waitMs, 0), 120_000);
  let c = await getCommand(db, principal, id);
  while (["queued", "delivered"].includes(c.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    c = await getCommand(db, principal, id);
  }
  return c;
}

export async function deviceAuditLog(db: Db, principal: Principal, deviceId: string, limit = 200) {
  requireTenantWide(principal);
  requirePermission(principal, "read");
  await loadDevice(db, principal, deviceId);
  const { rows } = await db.query(
    "SELECT id, principal_id, command_id, event, detail, at FROM device_audit WHERE tenant_id = $1 AND device_id = $2 ORDER BY id DESC LIMIT $3",
    [principal.tenantId, deviceId, Math.min(Math.max(limit, 1), 1000)]);
  return rows;
}

async function expireCommands(q: Queryable) {
  await q.query(
    `UPDATE device_commands SET status = 'expired', error = 'not finished in time', finished_at = clock_timestamp()
      WHERE status IN ('queued', 'delivered') AND expires_at < clock_timestamp()`);
}

// ---------------------------------------------------------------- device link

/** Unauthenticated except by the one-time code. */
export async function enrollDevice(db: Db, input: Record<string, unknown>) {
  const code = text(input.code, "code", 200);
  const publicKey = text(input.publicKey, "publicKey", 400);
  const platform = text(input.platform, "platform", 20);
  if (!["linux", "windows", "darwin"].includes(platform)) throw badRequest("platform must be linux, windows or darwin");
  let der: Buffer;
  try {
    der = Buffer.from(publicKey, "base64");
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("not ed25519");
  } catch {
    throw badRequest("publicKey must be an Ed25519 SPKI DER key, base64");
  }
  const hostname = typeof input.hostname === "string" ? input.hostname.slice(0, 200) : "";
  const version = typeof input.connectorVersion === "string" ? input.connectorVersion.slice(0, 40) : "";
  const capabilities = capabilityObject(input.capabilities);
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: string; tenant_id: string; created_by: string; name: string; grants: string[] }>(
      `SELECT id, tenant_id, created_by, name, grants FROM device_enrollments
        WHERE code_hash = $1 AND used_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE`, [sha256(code)]);
    const e = rows[0];
    if (!e) throw new AppError(401, "ENROLLMENT_INVALID", "Enrolment code is invalid, used or expired");
    const fingerprint = sha256(der).slice(0, 32);
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, name, public_key, fingerprint, platform, hostname, grants, capabilities, connector_version, enrolled_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (public_key) DO NOTHING RETURNING id`,
      [e.tenant_id, e.name, der.toString("base64"), fingerprint, platform, hostname, e.grants, JSON.stringify(capabilities), version, e.created_by]);
    if (!inserted.rows[0]) throw conflict("This key is already enrolled");
    const deviceId = inserted.rows[0].id;
    await tx.query("UPDATE device_enrollments SET used_at = clock_timestamp(), device_id = $2 WHERE id = $1", [e.id, deviceId]);
    await audit(tx, { tenantId: e.tenant_id, deviceId, principalId: e.created_by, event: "device.enrolled", detail: { enrollmentId: e.id, hostname, platform, fingerprint, version } });
    return { deviceId, name: e.name, grants: e.grants, fingerprint, protocol: PROTOCOL };
  });
}

function capabilityObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw badRequest("capabilities must be an object");
  if (JSON.stringify(value).length > 16 * 1024) throw badRequest("capabilities too large");
  return value as Record<string, unknown>;
}

export function signingPayload(method: string, path: string, timestamp: string, body: Buffer | string) {
  return `${PROTOCOL}\n${method.toUpperCase()}\n${path}\n${timestamp}\n${sha256(body)}`;
}

export interface LinkedDevice { id: string; tenantId: string; status: Device["status"]; grants: string[] }

/**
 * Authenticate one device request. Rejects unknown devices, bad signatures, clocks
 * outside ±2 min, and a timestamp already accepted for this device (replay).
 * A revoked device gets 410 with terminate: true.
 */
export async function authenticateDevice(db: Db, headers: Record<string, string | string[] | undefined>, method: string, path: string, body: Buffer): Promise<LinkedDevice> {
  const id = String(headers["x-avraxe-device"] ?? "");
  const ts = String(headers["x-avraxe-timestamp"] ?? "");
  const sig = String(headers["x-avraxe-signature"] ?? "");
  const unauthorized = (why: string, code = "DEVICE_UNAUTHORIZED") => new AppError(401, code, why);
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^\d{13}$/.test(ts) || !sig) throw unauthorized("Missing or malformed device signature headers");
  const t = Number(ts);
  if (Math.abs(Date.now() - t) > CLOCK_SKEW_MS) throw unauthorized("Device clock is more than 2 minutes off", "DEVICE_CLOCK_SKEW");
  const { rows } = await db.query<{ id: string; tenant_id: string; public_key: string; status: Device["status"]; grants: string[] }>(
    "SELECT id, tenant_id, public_key, status, grants FROM devices WHERE id = $1", [id]);
  const d = rows[0];
  if (!d) throw unauthorized("Unknown device");
  const key = createPublicKey({ key: Buffer.from(d.public_key, "base64"), format: "der", type: "spki" });
  let valid = false;
  try { valid = verify(null, Buffer.from(signingPayload(method, path, ts, body)), key, Buffer.from(sig, "base64")); } catch { valid = false; }
  if (!valid) throw unauthorized("Bad signature");
  if (d.status === "revoked") throw new AppError(410, "DEVICE_REVOKED", "Device was revoked by its owner", { terminate: true });
  // Each (device, timestamp) is accepted once; the skew window bounds how long that must be remembered.
  const fresh = await db.query("INSERT INTO device_request_nonces (device_id, ts) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, t]);
  if (!fresh.rowCount) throw unauthorized("This signed request was already used", "DEVICE_REPLAY");
  await db.query("DELETE FROM device_request_nonces WHERE device_id = $1 AND ts < $2", [id, Date.now() - 2 * CLOCK_SKEW_MS]);
  await db.query("UPDATE devices SET last_seen_at = clock_timestamp() WHERE id = $1", [id]);
  return { id: d.id, tenantId: d.tenant_id, status: d.status, grants: d.grants };
}

/** Long-poll: deliver up to a few queued commands, or wait for one up to waitMs. */
export async function pollCommands(db: Db, device: LinkedDevice, input: Record<string, unknown>, waitMs: number, isClosed: () => boolean = () => false) {
  if (input.capabilities !== undefined || input.connectorVersion !== undefined) {
    await db.query("UPDATE devices SET capabilities = COALESCE($2, capabilities), connector_version = COALESCE($3, connector_version) WHERE id = $1",
      [device.id, input.capabilities === undefined ? null : JSON.stringify(capabilityObject(input.capabilities)),
        typeof input.connectorVersion === "string" ? input.connectorVersion.slice(0, 40) : null]);
  }
  const deadline = Date.now() + Math.min(Math.max(waitMs, 0), 30_000);
  for (;;) {
    await expireCommands(db);
    const { status, grants, commands } = await withTransaction(db, async (tx) => {
      const { status, grants } = (await tx.query<Pick<Device, "status" | "grants">>(
        "SELECT status, grants FROM devices WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
        [device.tenantId, device.id])).rows[0]!;
      const commands = [];
      if (status === "active" && !isClosed()) {
        const { rows } = await tx.query<Command>(
          `UPDATE device_commands SET status='delivered', delivered_at=clock_timestamp()
            WHERE id IN (SELECT c.id FROM device_commands c
              JOIN principals p ON p.tenant_id=c.tenant_id AND p.id=c.principal_id
              WHERE c.tenant_id=$1 AND c.device_id=$2 AND c.status='queued'
              AND c.expires_at>clock_timestamp() AND (p.agent_id IS NULL OR (p.enabled
                AND EXISTS (SELECT 1 FROM api_tokens k WHERE k.principal_id=p.id AND k.revoked_at IS NULL
                  AND (k.expires_at IS NULL OR k.expires_at>clock_timestamp()))
                AND EXISTS (SELECT 1 FROM agent_device_grants g JOIN agents a
                  ON a.tenant_id=g.tenant_id AND a.id=g.agent_id AND a.enabled
                  WHERE g.tenant_id=c.tenant_id AND g.device_id=c.device_id AND g.agent_id=p.agent_id AND c.action=ANY(g.actions))))
              ORDER BY c.created_at,c.id LIMIT ${DELIVER_BATCH} FOR UPDATE OF c SKIP LOCKED)
            RETURNING ${COMMAND_COLUMNS}`, [device.tenantId, device.id]);
        for (const c of rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id))) {
          await audit(tx, { tenantId: device.tenantId, deviceId: device.id, commandId: c.id, event: "command.delivered", detail: { action: c.action } });
          commands.push({ id: c.id, action: c.action, args: c.args, timeoutMs: c.timeout_ms });
        }
      }
      return { status, grants, commands };
    });
    if (status === "revoked") return { terminate: true, commands: [] };
    if (commands.length || Date.now() >= deadline || isClosed()) return { paused: status === "paused", grants, commands };
    await new Promise((r) => setTimeout(r, 400));
  }
}

export async function submitResult(db: Db, device: LinkedDevice, commandId: string, input: Record<string, unknown>) {
  uuid(commandId, "command id");
  const okResult = input.ok === true;
  const error = okResult ? null : text(input.error ?? "failed", "error", 4000);
  const result = input.result === undefined ? null : input.result;
  const ms = typeof input.durationMs === "number" ? Math.round(input.durationMs) : null;
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ action: string }>(
      `UPDATE device_commands SET status = $3, result = $4, error = $5, finished_at = clock_timestamp()
        WHERE id = $1 AND device_id = $2 AND status = 'delivered' RETURNING action`,
      [commandId, device.id, okResult ? "succeeded" : "failed", JSON.stringify(result), error]);
    if (!rows[0]) throw conflict("Command is not awaiting a result from this device");
    await audit(tx, { tenantId: device.tenantId, deviceId: device.id, commandId, event: okResult ? "command.succeeded" : "command.failed",
      detail: { action: rows[0].action, durationMs: ms, ...(error ? { error: error.slice(0, 300) } : {}) } });
    return { accepted: true };
  });
}

/** The device reports a local event (connected, local stop, grant refused locally). */
export async function deviceEvent(db: Db, device: LinkedDevice, input: Record<string, unknown>) {
  const event = text(input.event, "event", 64);
  if (!/^(connector\.[a-z_.]+)$/.test(event)) throw badRequest("event must start with connector.");
  const detail = capabilityObject(input.detail ?? {});
  await audit(db, { tenantId: device.tenantId, deviceId: device.id, event, detail });
  return { recorded: true };
}
