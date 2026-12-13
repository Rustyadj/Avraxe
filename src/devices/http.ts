// HTTP surface for desktop connectors. Owner routes use bearer tokens like the rest of
// the API; /api/device-link/* is the device side and authenticates by signature, with
// its own body limits (results such as screenshots are larger than API requests).
import type { IncomingMessage } from "node:http";
import type { Db } from "../db/pool.ts";
import { AppError, badRequest, notFound } from "../errors.ts";
import type { Principal } from "../identity/principals.ts";
import {
  authenticateDevice, awaitCommand, createEnrollment, deviceAuditLog, deviceEvent, enqueueCommand, enrollDevice,
  deviceAgentGrant, getCommand, getDevice, listDevices, MAX_RESULT_BYTES, pollCommands, setDeviceGrants, setDeviceStatus, submitResult,
} from "./devices.ts";

const ID = "([0-9a-fA-F-]{36})";
const ok = (body: unknown, status = 200) => ({ status, body });

interface Ctx { principal: Principal; params: string[]; query: URLSearchParams; body: () => Promise<Record<string, unknown>> }
export interface DeviceRoute { method: string; pattern: RegExp; handler: (ctx: Ctx) => Promise<{ status: number; body: unknown }> }

export function deviceRoutes(db: Db): DeviceRoute[] {
  return [
    { method: "POST", pattern: /^\/api\/device-enrollments$/, handler: async ({ principal, body }) => ok(await createEnrollment(db, principal, await body()), 201) },
    { method: "GET", pattern: /^\/api\/devices$/, handler: async ({ principal }) => ok(await listDevices(db, principal)) },
    { method: "GET", pattern: new RegExp(`^/api/devices/${ID}$`), handler: async ({ principal, params }) => ok(await getDevice(db, principal, params[0]!)) },
    { method: "PUT", pattern: new RegExp(`^/api/devices/${ID}/grants$`), handler: async ({ principal, params, body }) => ok(await setDeviceGrants(db, principal, params[0]!, await body())) },
    { method: "GET", pattern: new RegExp(`^/api/devices/${ID}/agents/${ID}/grants$`), handler: async ({ principal, params }) =>
      ok(await deviceAgentGrant(db, principal, params[0]!, params[1]!)) },
    { method: "PUT", pattern: new RegExp(`^/api/devices/${ID}/agents/${ID}/grants$`), handler: async ({ principal, params, body }) =>
      ok(await deviceAgentGrant(db, principal, params[0]!, params[1]!, await body())) },
    { method: "POST", pattern: new RegExp(`^/api/devices/${ID}/pause$`), handler: async ({ principal, params }) => ok(await setDeviceStatus(db, principal, params[0]!, "paused")) },
    { method: "POST", pattern: new RegExp(`^/api/devices/${ID}/resume$`), handler: async ({ principal, params }) => ok(await setDeviceStatus(db, principal, params[0]!, "active")) },
    { method: "POST", pattern: new RegExp(`^/api/devices/${ID}/revoke$`), handler: async ({ principal, params }) => ok(await setDeviceStatus(db, principal, params[0]!, "revoked")) },
    { method: "GET", pattern: new RegExp(`^/api/devices/${ID}/audit$`), handler: async ({ principal, params, query }) => ok(await deviceAuditLog(db, principal, params[0]!, Number(query.get("limit") ?? 200))) },
    {
      method: "POST",
      pattern: new RegExp(`^/api/devices/${ID}/commands$`),
      handler: async ({ principal, params, body }) => {
        const input = await body();
        const waitMs = input.waitMs === undefined ? 0 : Number(input.waitMs);
        if (!Number.isFinite(waitMs) || waitMs < 0) throw badRequest("waitMs must be a non-negative number");
        const queued = await enqueueCommand(db, principal, params[0]!, input);
        const command = waitMs > 0 ? await awaitCommand(db, principal, queued.id, waitMs) : queued;
        return ok(command, ["queued", "delivered"].includes(command.status) ? 202 : 200);
      },
    },
    { method: "GET", pattern: new RegExp(`^/api/device-commands/${ID}$`), handler: async ({ principal, params, query }) => {
      const waitMs = Number(query.get("waitMs") ?? 0);
      return ok(waitMs > 0 ? await awaitCommand(db, principal, params[0]!, waitMs) : await getCommand(db, principal, params[0]!));
    } },
  ];
}

async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parse(raw: Buffer): Record<string, unknown> {
  if (!raw.length) return {};
  try {
    const v = JSON.parse(raw.toString("utf8"));
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
    return v;
  } catch { throw badRequest("Body is not a JSON object"); }
}

/** /api/device-link/* — returns null when the path is not a device-link route. */
export async function handleDeviceLink(db: Db, req: IncomingMessage, path: string, method: string, isClosed: () => boolean) {
  if (!path.startsWith("/api/device-link/")) return null;
  if (method !== "POST") throw new AppError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  if (path === "/api/device-link/enroll") return ok(await enrollDevice(db, parse(await readRaw(req, 64 * 1024))), 201);
  const result = /^\/api\/device-link\/commands\/([0-9a-fA-F-]{36})\/result$/.exec(path);
  const raw = await readRaw(req, result ? MAX_RESULT_BYTES + 64 * 1024 : 64 * 1024);
  const device = await authenticateDevice(db, req.headers, method, path, raw);
  const body = parse(raw);
  if (path === "/api/device-link/poll") {
    const waitMs = body.waitMs === undefined ? 25_000 : Number(body.waitMs);
    return ok(await pollCommands(db, device, body, Number.isFinite(waitMs) ? waitMs : 25_000, isClosed));
  }
  if (result) return ok(await submitResult(db, device, result[1]!.toLowerCase(), body));
  if (path === "/api/device-link/events") return ok(await deviceEvent(db, device, body));
  throw notFound("Route");
}
