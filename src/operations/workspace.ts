import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { badRequest } from "../errors.ts";
import { object, text, uuid } from "../validate.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";

type Grant = { tenantId: string; agentId: string; id: string; workspace: string; file: string };
type BrokerOptions = { url: string; token: string; grants: Grant[] };
const failure = (cause: "security" | "authorization" | "tool_unavailable" | "verification_failed", code: string, message: string) =>
  new OperationFailure({ cause, code, message });

export function workspaceCapability(config: BrokerOptions): Capability {
  const origin = new URL(config.url);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
    origin.pathname !== "/" || origin.search || origin.hash || !config.token) throw new Error("Invalid workspace broker configuration");

  const key = (...ids: string[]) => JSON.stringify(ids);
  const allowed = new Map<string, Grant>();
  for (const grant of config.grants) {
    const index = key(grant.tenantId, grant.agentId, grant.id);
    if (allowed.has(index)) throw badRequest("Duplicate workspace grant");
    allowed.set(index, grant);
  }
  function grantFor(parameters: Record<string, unknown>, { principal, agentId }: OperationContext) {
    const grant = allowed.get(key(principal.tenantId, agentId, String(parameters.target)));
    if (!grant) throw failure("authorization", "WORKSPACE_NOT_GRANTED", "The agent has no grant for this workspace file");
    return grant;
  }
  async function get(path: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, {
      redirect: "error", cache: "no-store", headers: { authorization: `Bearer ${config.token}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    }).catch(() => { throw failure("tool_unavailable", "BROKER_UNREACHABLE", "The workspace broker could not be reached"); });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw failure("security", "BROKER_CREDENTIAL_REJECTED", "The broker rejected its service credential");
      if (response.status === 403) throw failure("authorization", "BROKER_DENIED", "The broker denied access");
      throw failure("tool_unavailable", "BROKER_HTTP_" + response.status, "The broker resource did not respond successfully");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (!response.body) throw failure("verification_failed", "BROKER_INVALID_RESPONSE", "Broker response body was absent");
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 96_000) throw failure("verification_failed", "BROKER_RESPONSE_LIMIT", "The broker response exceeded the verification limit");
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  return {
    id: "workspace.file.verify",
    description: "Verify an explicitly granted file in an existing isolated workspace using its expected SHA-256",
    eligible: (parameters, principal) => Boolean(principal.agentId && allowed.has(key(principal.tenantId, principal.agentId, String(parameters.target)))),
    visible: (principal) => config.grants.some((grant) => grant.tenantId === principal.tenantId && (!principal.agentId || grant.agentId === principal.agentId)),
    validate(parameters) {
      const sha256 = text(parameters.sha256, "sha256", 64);
      if (!/^[a-f0-9]{64}$/.test(sha256)) throw badRequest("sha256 must be a lowercase hex digest");
      return { target: text(parameters.target, "target", 100), sha256 };
    },
    approaches: [{
      id: "discover-broker-session",
      description: "Discover an existing permitted broker session within the agent's workspace",
      async research(parameters, context) {
        grantFor(parameters, context);
        return { available: true, reason: "A read-only broker target is granted to this agent" };
      },
      async execute(parameters, context) {
        const grant = grantFor(parameters, context);
        const sessions = await get("/v1/sessions", { tenantId: grant.tenantId }, context.signal);
        if (!Array.isArray(sessions)) throw failure("verification_failed", "BROKER_INVALID_SESSION_LIST", "Broker returned an invalid session list");
        const match = sessions.find((session) => session?.tenantId === grant.tenantId &&
          session.agentId === grant.agentId && session.workspace === grant.workspace);
        if (!match) throw failure("tool_unavailable", "WORKSPACE_SESSION_MISSING", "The configured workspace has no active session for the agent");
        return { sessionId: uuid(match.sessionId, "sessionId") };
      },
    }],
    verifier: {
      id: "broker-file-readback",
      async check(parameters, candidate, context) {
        const grant = grantFor(parameters, context);
        const session = uuid(candidate.sessionId, "sessionId");
        const tenant = { tenantId: grant.tenantId };
        const details = object(await get(`/v1/sessions/${session}`, tenant, context.signal));
        if (details.sessionId !== session || details.tenantId !== grant.tenantId || details.agentId !== grant.agentId ||
          details.workspace !== grant.workspace) throw failure("security", "BROKER_SESSION_SCOPE_MISMATCH", "The broker session scope did not match the grant");
        const result = object(await get(`/v1/sessions/${session}/files`, { ...tenant, path: grant.file }, context.signal));
        if (typeof result.contentBase64 !== "string" || result.path !== `/workspace/${grant.file}`) {
          throw failure("verification_failed", "BROKER_INVALID_FILE", "The broker did not return the granted file");
        }
        const bytes = Buffer.from(result.contentBase64, "base64");
        if (bytes.length !== result.bytes || bytes.toString("base64") !== result.contentBase64) {
          throw failure("verification_failed", "BROKER_INVALID_FILE", "The broker file response failed validation");
        }
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (sha256 !== parameters.sha256) throw failure("verification_failed", "WORKSPACE_DIGEST_MISMATCH", "The file digest did not match the acceptance criteria");
        return { passed: true, facts: { target: grant.id, sha256, bytes: bytes.length } };
      },
    },
  };
}

export function workspaceOptions(env: NodeJS.ProcessEnv): BrokerOptions | undefined {
  if (!env.AVRAXE_WORKSPACE_READ_GRANTS) return;
  const entries: unknown = JSON.parse(env.AVRAXE_WORKSPACE_READ_GRANTS);
  if (!Array.isArray(entries) || entries.length > 100) throw badRequest("Workspace read grants must be an array of up to 100 entries");
  const grants = entries.map((entry) => {
    const grant = object(entry);
    const workspace = text(grant.workspace, "workspace", 40);
    const file = text(grant.file, "file", 200);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(workspace) ||
      file.split("/").some((part) => !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(part))) throw badRequest("Invalid workspace or relative file path");
    return { tenantId: uuid(grant.tenantId, "tenantId"), agentId: uuid(grant.agentId, "agentId"),
      id: text(grant.id, "target", 100), workspace, file };
  });
  const token = (env.AVRAXE_SANDBOX_TOKEN_FILE ? readFileSync(env.AVRAXE_SANDBOX_TOKEN_FILE, "utf8") : env.AVRAXE_SANDBOX_TOKEN ?? "").trim();
  return { url: text(env.AVRAXE_SANDBOX_URL, "sandbox broker URL"), token, grants };
}
