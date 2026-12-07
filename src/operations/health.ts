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
    return { tenantId, agentId, id, liveness, readiness, status, acceptance: endpoint(entry.acceptance), field };
  });
}

function failed(status: number): OperationFailure {
  if (status === 401 || status === 403) return new OperationFailure({ cause: "authorization", code: "PROBE_DENIED", message: "The configured endpoint rejected access" });
  return new OperationFailure({ cause: status === 404 || status === 405 ? "tool_unavailable" : "technical",
    code: "PROBE_HTTP_" + status, message: `The configured endpoint returned HTTP ${status}` });
}

async function get(url: URL, signal: AbortSignal, method = "GET"): Promise<Response> {
  try {
    return await fetch(url, {
      method, redirect: "error", headers: { "cache-control": "no-cache" },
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

export function healthCapability(targets: HealthTarget[]): Capability {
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
    id: "http.health",
    description: "Probe an explicitly granted service and independently verify its health response",
    eligible: (parameters, principal) => allowed.has(JSON.stringify([principal.tenantId, principal.agentId, parameters.target])),
    visible: (principal) => targets.some((target) => target.tenantId === principal.tenantId && (!principal.agentId || target.agentId === principal.agentId)),
    validate(parameters) {
      return { target: text(parameters.target, "target", 100) };
    },
    approaches: approaches.map(({ key, method, description }) => ({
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
        const target = lookup(parameters, context);
        const response = await get(target.acceptance, context.signal);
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
        return { passed: true, facts: { target: target.id, status: response.status, field: target.field, value: true } };
      },
    },
  };
}
