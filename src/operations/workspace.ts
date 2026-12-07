import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { withTransaction } from "../db/pool.ts";
import { badRequest } from "../errors.ts";
import { object, text, uuid } from "../validate.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";

export type WorkspaceGrant = { tenantId: string; agentId: string; id: string; workspace: string; file: string };
type Grant = WorkspaceGrant;
export type BrokerOptions = { url: string; token: string; grants: Grant[]; artifactGrants?: Grant[] };
export function artifactWorkspace(grant: WorkspaceGrant): string {
  return "art-" + createHash("sha256").update(JSON.stringify([grant.agentId, grant.workspace])).digest("hex").slice(0, 32);
}

const failure = (cause: "security" | "authorization" | "tool_unavailable" | "verification_failed", code: string, message: string, retryable = false) =>
  new OperationFailure({ cause, code, message, ...(retryable ? { retryable } : {}) });

export function workspaceCapability(config: BrokerOptions): Capability {
  return workspaceContract(config, config.grants, false);
}

export function artifactCapability(config: BrokerOptions): Capability {
  return workspaceContract(config, config.artifactGrants ?? [], true);
}

function workspaceContract(config: BrokerOptions, grants: Grant[], writes: boolean): Capability {
  const origin = new URL(config.url);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
    origin.pathname !== "/" || origin.search || origin.hash || !config.token) throw new Error("Invalid workspace broker configuration");

  const key = (...ids: string[]) => JSON.stringify(ids);
  const allowed = new Map<string, Grant>();
  // The broker volume key is tenant + workspace, so artifact workspaces must
  // be unique per agent even when the operator uses the same grant name.
  for (const grant of grants) {
    const index = key(grant.tenantId, grant.agentId, grant.id);
    if (allowed.has(index)) throw badRequest("Duplicate workspace grant");
    const workspace = writes ? artifactWorkspace(grant) : grant.workspace;
    allowed.set(index, { ...grant, workspace });
  }
  function grantFor(parameters: Record<string, unknown>, { principal, agentId }: OperationContext) {
    const grant = allowed.get(key(principal.tenantId, agentId, String(parameters.target)));
    if (!grant) throw failure("authorization", "WORKSPACE_NOT_GRANTED", "The agent has no grant for this workspace file");
    return grant;
  }
  async function request(path: string, params: Record<string, string>, signal: AbortSignal,
    write?: { method: "POST" | "PUT"; body: object }): Promise<unknown> {
    const url = new URL(path, origin);
    url.search = new URLSearchParams(params).toString();
    const response = await fetch(url, {
      method: write?.method ?? "GET",
      redirect: "error", cache: "no-store",
      headers: { authorization: `Bearer ${config.token}`, ...(write ? { "content-type": "application/json" } : {}) },
      ...(write ? { body: JSON.stringify(write.body) } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(write?.method === "POST" ? 15_000 : 5_000)]),
    }).catch(() => { throw failure("tool_unavailable", "BROKER_UNREACHABLE", "The workspace broker could not be reached", true); });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw failure("security", "BROKER_CREDENTIAL_REJECTED", "The broker rejected its service credential");
      if (response.status === 403) throw failure("authorization", "BROKER_DENIED", "The broker denied access");
      throw failure("tool_unavailable", "BROKER_HTTP_" + response.status, "The broker resource did not respond successfully", [408, 429, 502, 503, 504].includes(response.status));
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

  function matches(session: Record<string, unknown>, grant: Grant) {
    return session.tenantId === grant.tenantId && session.agentId === grant.agentId && session.workspace === grant.workspace
      && (!writes || (session.network === "none" && session.profile === "shell"));
  }
  async function find(grant: Grant, context: OperationContext) {
    const sessions = await request("/v1/sessions", { tenantId: grant.tenantId }, context.signal);
    if (!Array.isArray(sessions)) throw failure("verification_failed", "BROKER_INVALID_SESSION_LIST", "Broker returned an invalid session list");
    return sessions.find((session) => session && typeof session === "object" && matches(session, grant));
  }
  async function checkScope(grant: Grant, session: string, context: OperationContext) {
    const details = object(await request(`/v1/sessions/${session}`, { tenantId: grant.tenantId }, context.signal));
    if (details.sessionId !== session || !matches(details, grant)) {
      throw failure("security", "BROKER_SESSION_SCOPE_MISMATCH", "The broker session scope did not match the grant");
    }
  }
  const artifactPath = (grant: Grant, operationId: string) => `${grant.file}.${operationId}`;
  async function readback(grant: Grant, session: string, path: string, context: OperationContext) {
    await checkScope(grant, session, context);
    const result = object(await request(`/v1/sessions/${session}/files`, { tenantId: grant.tenantId, path }, context.signal));
    if (typeof result.contentBase64 !== "string" || result.path !== `/workspace/${path}`) {
      throw failure("verification_failed", "BROKER_INVALID_FILE", "The broker did not return the granted file");
    }
    const bytes = Buffer.from(result.contentBase64, "base64");
    if (bytes.length !== result.bytes || bytes.toString("base64") !== result.contentBase64) {
      throw failure("verification_failed", "BROKER_INVALID_FILE", "The broker file response failed validation");
    }
    return bytes;
  }
  async function save(grant: Grant, session: string, content: string, context: OperationContext) {
    await checkScope(grant, session, context);
    const path = artifactPath(grant, context.operationId);
    await withTransaction(context.db, async (tx) => {
      // Recheck the lease and principal while the idempotent external write is dispatched.
      await context.authorizeWrite(tx);
      const receipt = object(await request(`/v1/sessions/${session}/files`, {}, context.signal, {
        method: "PUT", body: { tenantId: grant.tenantId, path, mode: 0o600, contentBase64: Buffer.from(content).toString("base64") },
      }));
      if (receipt.path !== `/workspace/${path}` || receipt.bytes !== Buffer.byteLength(content)) {
        throw failure("verification_failed", "BROKER_INVALID_RECEIPT", "Broker did not acknowledge the expected file write");
      }
    });
    return { sessionId: session };
  }
  async function discover(parameters: Record<string, unknown>, context: OperationContext) {
    const grant = grantFor(parameters, context);
    const session = await find(grant, context);
    if (!session) throw failure("tool_unavailable", "WORKSPACE_SESSION_MISSING", "The configured workspace has no active session for the agent");
    return { grant, sessionId: brokerSessionId(session.sessionId) };
  }

  return {
    id: writes ? "workspace.artifact.create" : "workspace.file.verify",
    description: writes ? "Write a task-owned text artifact and verify its bytes using the sandbox broker"
      : "Verify an explicitly granted file in an existing isolated workspace using its expected SHA-256",
    eligible: (parameters, principal) => Boolean(principal.agentId && allowed.has(key(principal.tenantId, principal.agentId, String(parameters.target)))),
    visible: (principal) => grants.some((grant) => grant.tenantId === principal.tenantId && (!principal.agentId || grant.agentId === principal.agentId)),
    validate(parameters) {
      const target = text(parameters.target, "target", 100);
      if (writes) {
        const content = parameters.content;
        if (typeof content !== "string" || !content.length || Buffer.byteLength(content) > 4000) throw badRequest("content must contain 1 to 4000 UTF-8 bytes");
        return { target, content };
      }
      const sha256 = text(parameters.sha256, "sha256", 64);
      if (!/^[a-f0-9]{64}$/.test(sha256)) throw badRequest("sha256 must be a lowercase hex digest");
      return { target, sha256 };
    },
    approaches: writes ? [
      {
        id: "read-existing-artifact",
        description: "Recover an already committed task-owned artifact by reading it from an active session",
        async research(parameters, context) {
          const grant = grantFor(parameters, context);
          const active = await find(grant, context);
          return { available: Boolean(active), reason: active ? "An isolated workspace session is active" : "No existing session is available" };
        },
        async execute(parameters, context) {
          const { grant, sessionId } = await discover(parameters, context);
          const bytes = await readback(grant, sessionId, artifactPath(grant, context.operationId), context);
          if (!bytes.equals(Buffer.from(String(parameters.content)))) {
            throw failure("security", "ARTIFACT_CONTENT_CONFLICT", "A task-owned artifact already has different bytes");
          }
          return { sessionId };
        },
      },
      {
        id: "write-active-workspace",
        description: "Write the task-owned artifact through the broker file API using an active session",
        async research(parameters, context) {
          const active = await find(grantFor(parameters, context), context);
          return { available: Boolean(active), reason: active ? "The broker has a scoped file endpoint" : "No existing session is available" };
        },
        async execute(parameters, context) {
          const { grant, sessionId } = await discover(parameters, context);
          return save(grant, sessionId, String(parameters.content), context);
        },
      },
      {
        id: "open-shell-and-write",
        description: "Open a broker-managed network-disabled shell session and use its file API",
        async research(parameters, context) {
          const grant = grantFor(parameters, context);
          const profiles = await request("/v1/profiles", { tenantId: grant.tenantId }, context.signal);
          const available = Array.isArray(profiles) && profiles.some((p) => p?.id === "shell" && p.available === true && p.permitted === true);
          return { available, reason: available ? "The broker permits the shell profile" : "The broker has no permitted shell profile" };
        },
        async execute(parameters, context) {
          const grant = grantFor(parameters, context);
          const session = await withTransaction(context.db, async (tx) => {
            await context.authorizeWrite(tx);
            return object(await request("/v1/sessions", {}, context.signal, {
              method: "POST", body: { tenantId: grant.tenantId, agentId: grant.agentId, workspace: grant.workspace,
                profile: "shell", network: "none", reuse: true, ttlSeconds: 300 },
            }));
          });
          if (!matches(session, grant)) throw failure("security", "BROKER_SESSION_SCOPE_MISMATCH", "The broker session scope did not match the grant");
          return save(grant, brokerSessionId(session.sessionId), String(parameters.content), context);
        },
      },
    ] : [{
      id: "discover-broker-session",
      description: "Discover an existing permitted broker session within the agent's workspace",
      async research(parameters, context) {
        grantFor(parameters, context);
        return { available: true, reason: "A read-only broker target is granted to this agent" };
      },
      async execute(parameters, context) {
        const { sessionId } = await discover(parameters, context);
        return { sessionId };
      },
    }],
    verifier: {
      id: "broker-file-readback",
      async check(parameters, candidate, context) {
        const grant = grantFor(parameters, context);
        const session = brokerSessionId(candidate.sessionId);
        const path = writes ? artifactPath(grant, context.operationId) : grant.file;
        const bytes = await readback(grant, session, path, context);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const expected = writes ? createHash("sha256").update(String(parameters.content)).digest("hex") : parameters.sha256;
        if (sha256 !== expected) throw failure("verification_failed", "WORKSPACE_DIGEST_MISMATCH", "The file digest did not match the acceptance criteria");
        return { passed: true, facts: { target: grant.id, sha256, bytes: bytes.length, ...(writes ? { path, sessionId: session } : {}) } };
      },
    },
  };
}

export function workspaceOptions(env: NodeJS.ProcessEnv): BrokerOptions | undefined {
  if (!env.AVRAXE_WORKSPACE_READ_GRANTS && !env.AVRAXE_WORKSPACE_ARTIFACT_GRANTS && !env.AVRAXE_BROWSER_PAGE_GRANTS) return;
  const grants = parseGrants(env.AVRAXE_WORKSPACE_READ_GRANTS, false);
  const artifactGrants = parseGrants(env.AVRAXE_WORKSPACE_ARTIFACT_GRANTS, true);
  const token = (env.AVRAXE_SANDBOX_TOKEN_FILE ? readFileSync(env.AVRAXE_SANDBOX_TOKEN_FILE, "utf8") : env.AVRAXE_SANDBOX_TOKEN ?? "").trim();
  return { url: text(env.AVRAXE_SANDBOX_URL, "sandbox broker URL"), token, grants, artifactGrants };
}


export function brokerSessionId(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{24}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.test(value)) {
    throw failure("verification_failed", "BROKER_INVALID_SESSION_ID", "Broker returned an invalid session identifier");
  }
  return value;
}

function parseGrants(raw: string | undefined, basenameOnly: boolean): Grant[] {
  if (!raw) return [];
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries) || entries.length > 100) throw badRequest("Workspace grants must be an array of up to 100 entries");
  return entries.map((entry) => {
    const grant = object(entry);
    const workspace = text(grant.workspace, "workspace", 40);
    const file = text(grant.file, "file", 200);
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(workspace) || (basenameOnly && file.includes("/")) ||
      file.split("/").some((part) => !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(part))) throw badRequest("Invalid workspace or relative file path");
    return { tenantId: uuid(grant.tenantId, "tenantId"), agentId: uuid(grant.agentId, "agentId"),
      id: text(grant.id, "target", 100), workspace, file };
  });
}
