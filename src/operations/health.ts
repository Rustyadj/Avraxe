import { withTransaction } from "../db/pool.ts";
import { badRequest } from "../errors.ts";
import { object, text, uuid } from "../validate.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";

type HealthTarget = {
  tenantId: string;
  agentId: string;
  id: string;
  liveness: URL;
  readiness: URL;
  status: URL;
  acceptance: URL;
  field: string;
  repair?: { restore: URL; reconcile: URL };
};

function endpoint(value: unknown): URL {
  const url = new URL(text(value, "endpoint", 1000));
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw badRequest("Health target URLs must use HTTPS or loopback HTTP without credentials, query or fragment");
  }
  return url;
}

export function parseHealthTargets(config: string | undefined): HealthTarget[] {
  if (!config) return [];
  const value: unknown = JSON.parse(config);
  if (!Array.isArray(value) || value.length > 100) throw badRequest("Health targets must be an array of up to 100 entries");
  const keys = new Set<string>();
  return value.map((raw) => {
    const entry = object(raw);
    const tenantId = uuid(entry.tenantId, "tenantId");
    const agentId = uuid(entry.agentId, "agentId");
    const id = text(entry.id, "target", 100);
    const key = JSON.stringify([tenantId, agentId, id]);
    if (keys.has(key)) throw badRequest("Duplicate health target");
    keys.add(key);
    const field = text(entry.field ?? "ok", "acceptance field", 50);
    const liveness = endpoint(entry.liveness);
    const readiness = endpoint(entry.readiness);
    const status = endpoint(entry.status);
    if (new Set([liveness.href, readiness.href, status.href]).size !== 3) throw badRequest("Provide three distinct probe URLs");
    const acceptance = endpoint(entry.acceptance);
    if (entry.repair === undefined) return { tenantId, agentId, id, liveness, readiness, status, acceptance, field };
    const repair = object(entry.repair);
    const restore = endpoint(repair.restore);
    const reconcile = endpoint(repair.reconcile);
    if (restore.origin !== acceptance.origin || reconcile.origin !== acceptance.origin ||
      new Set([restore.href, reconcile.href, acceptance.href, readiness.href, liveness.href, status.href]).size !== 6) {
      throw badRequest("Repair requires distinct control endpoints on the acceptance origin");
    }
    return { tenantId, agentId, id, liveness, readiness, status, acceptance, field, repair: { restore, reconcile } };
  });
}

function failed(status: number): OperationFailure {
  if (status === 401 || status === 403) return new OperationFailure({ cause: "authorization", code: "PROBE_DENIED", message: "The configured endpoint rejected access" });
  return new OperationFailure({ cause: status === 404 || status === 405 ? "tool_unavailable" : "technical",
    code: "PROBE_HTTP_" + status, message: `The configured endpoint returned HTTP ${status}` });
}

async function get(url: URL, signal: AbortSignal, method = "GET", requestKey?: string): Promise<Response> {
  try {
    return await fetch(url, {
      method, redirect: "error", headers: { "cache-control": "no-cache", ...(requestKey ? { "idempotency-key": requestKey } : {}) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
  } catch {
    throw new OperationFailure({ cause: "technical", code: "PROBE_UNREACHABLE", message: "The configured endpoint did not return a usable response" });
  }
}

async function readSmallJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 16_384) throw new Error("Health response exceeds the verification limit");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function assertHealth(target: HealthTarget, signal: AbortSignal) {
  const response = await get(target.acceptance, signal);
  if (!response.ok) {
    await response.body?.cancel();
    throw failed(response.status);
  }
  const payload = await readSmallJson(response).catch(() => null);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || !Object.hasOwn(payload, target.field) || (payload as Record<string, unknown>)[target.field] !== true) {
    throw new OperationFailure({ cause: "verification_failed", code: "HEALTH_ASSERTION_FAILED",
      message: "The independent health endpoint did not return the required true field" });
  }
  return { target: target.id, status: response.status, field: target.field, value: true };
}

export function healthCapability(targets: HealthTarget[], repairs = false): Capability {
  if (repairs) targets = targets.filter((target) => target.repair);
  const allowed = new Map(targets.map((target) => [JSON.stringify([target.tenantId, target.agentId, target.id]), target]));
  const lookup = (parameters: Record<string, unknown>, context: OperationContext) => {
    const target = allowed.get(JSON.stringify([context.principal.tenantId, context.agentId, parameters.target]));
    if (!target) throw new OperationFailure({ cause: "authorization", code: "TARGET_NOT_GRANTED", message: "The agent has no grant for this health target" });
    return target;
  };
  const approaches = [
    { key: "liveness", method: "HEAD", description: "Test liveness with the configured HTTP HEAD probe" },
    { key: "readiness", method: "GET", description: "Read the configured readiness endpoint" },
    { key: "status", method: "GET", description: "Read the separately configured service status endpoint" },
  ] as const;
  return {
    id: repairs ? "http.repair" : "http.health",
    description: repairs ? "Recover a granted service through its fixed idempotent control endpoints and independently verify health"
      : "Probe an explicitly granted service and independently verify its health response",
    eligible: (parameters, principal) => allowed.has(JSON.stringify([principal.tenantId, principal.agentId, parameters.target])),
    visible: (principal) => targets.some((target) => target.tenantId === principal.tenantId && (!principal.agentId || target.agentId === principal.agentId)),
    validate(parameters) {
      return { target: text(parameters.target, "target", 100) };
    },
    approaches: repairs ? [
      {
        id: "confirm-existing-health",
        description: "Read the acceptance endpoint before attempting any action",
        async research(parameters, context) {
          lookup(parameters, context);
          return { available: true, reason: "There is an independent acceptance endpoint to inspect" };
        },
        async execute(parameters, context) {
          return assertHealth(lookup(parameters, context), context.signal);
        },
      },
      ...(["restore", "reconcile"] as const).map((key) => ({
        id: key,
        description: `Invoke the separately granted idempotent ${key} endpoint when health is degraded`,
        async research(parameters: Record<string, unknown>, context: OperationContext) {
          lookup(parameters, context);
          return { available: true, reason: "The service has an explicit grant for this repair endpoint" };
        },
        async execute(parameters: Record<string, unknown>, context: OperationContext) {
          const target = lookup(parameters, context);
          try { return await assertHealth(target, context.signal); }
          catch (error) {
            if (!(error instanceof OperationFailure) || !["HEALTH_ASSERTION_FAILED", "PROBE_HTTP_500",
              "PROBE_HTTP_502", "PROBE_HTTP_503"].includes(error.failure.code)) throw error;
          }
          return withTransaction(context.db, async (tx) => {
            await context.authorizeWrite(tx);
            const response = await get(target.repair![key], context.signal, "POST", context.operationId);
            await response.body?.cancel();
            if (!response.ok) throw failed(response.status);
            return { dispatched: key };
          });
        },
      })),
    ] : approaches.map(({ key, method, description }) => ({
      id: key,
      description,
      async research(parameters, context) {
        lookup(parameters, context);
        return { available: true, reason: description };
      },
      async execute(parameters, context) {
        const response = await get(lookup(parameters, context)[key], context.signal, method);
        await response.body?.cancel();
        if (!response.ok) throw failed(response.status);
        return { status: response.status };
      },
    })),
    verifier: {
      id: "independent-health-assertion",
      async check(parameters, _candidate, context) {
        return { passed: true, facts: await assertHealth(lookup(parameters, context), context.signal) };
      },
    },
  };
}
