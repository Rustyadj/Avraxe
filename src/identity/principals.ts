import { createHash, randomBytes } from "node:crypto";
import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, forbidden, notFound, unauthorized } from "../errors.ts";
import { text, uuid } from "../validate.ts";

export type Role = "owner" | "operator" | "viewer";
export const ROLES: readonly Role[] = ["owner", "operator", "viewer"];

export interface Principal {
  principalId: string;
  tenantId: string;
  name: string;
  role: Role;
  agentId?: string;
  /** Set only by the gateway when an agent identity reaches another agent; never from a request. */
  fromAgent?: string;
}

export type Permission = "read" | "write" | "admin";
const GRANTS: Record<Role, readonly Permission[]> = {
  owner: ["read", "write", "admin"],
  operator: ["read", "write"],
  viewer: ["read"],
};

/** Authentication is not authorization: every handler states what it needs. */
export function requirePermission(principal: Principal, permission: Permission): void {
  if (!GRANTS[principal.role].includes(permission)) throw forbidden();
}

/** Bound runtime credentials may operate on one agent, never on the tenant administration surface. */
export function requireTenantWide(principal: Principal): void {
  if (principal.agentId) throw forbidden();
}

const TOKEN_PREFIX = "avx_";
const hashToken = (token: string) => createHash("sha256").update(token, "utf8").digest();

function newToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

async function issueToken(q: Queryable, principalId: string, label: string, expiresAt: Date | null): Promise<string> {
  const token = newToken();
  await q.query("INSERT INTO api_tokens (principal_id, token_hash, label, expires_at) VALUES ($1, $2, $3, $4)", [
    principalId,
    hashToken(token),
    label,
    expiresAt,
  ]);
  return token;
}

/** Create a tenant with its first owner. The token is returned once and never stored. */
export async function bootstrapTenant(db: Db, input: { tenantName: string; ownerName: string }) {
  const tenantName = text(input.tenantName, "Tenant name", 200);
  const ownerName = text(input.ownerName, "Owner name", 200);
  return withTransaction(db, async (tx) => {
    const tenant = await tx.query<{ id: string }>("INSERT INTO tenants (name) VALUES ($1) RETURNING id", [tenantName]);
    const tenantId = tenant.rows[0]!.id;
    const owner = await tx.query<{ id: string }>(
      "INSERT INTO principals (tenant_id, name, role) VALUES ($1, $2, 'owner') RETURNING id",
      [tenantId, ownerName],
    );
    const principalId = owner.rows[0]!.id;
    const token = await issueToken(tx, principalId, "bootstrap", null);
    return { tenantId, principalId, token };
  });
}

/**
 * Break-glass owner recovery, for when every owner token is lost. Not reachable over
 * HTTP: only someone who can run the CLI with the database credentials (host root)
 * can call it. Issues a new token for the tenant's earliest enabled owner and, with
 * revokeExisting, revokes every other token that owner holds. The token is returned
 * once; the label records that it came from recovery.
 */
export async function recoverOwner(db: Db, input: { tenantId: string; revokeExisting: boolean }) {
  if (!/^[0-9a-f-]{36}$/i.test(input.tenantId)) throw new Error("Tenant id must be a UUID");
  return withTransaction(db, async (tx) => {
    const owner = await tx.query<{ id: string; name: string }>(
      `SELECT id, name FROM principals WHERE tenant_id = $1 AND role = 'owner' AND enabled
        ORDER BY created_at, id LIMIT 1 FOR UPDATE`, [input.tenantId]);
    const principal = owner.rows[0];
    if (!principal) throw new Error("No enabled owner in that tenant");
    let revoked = 0;
    if (input.revokeExisting) {
      const r = await tx.query("UPDATE api_tokens SET revoked_at = clock_timestamp() WHERE principal_id = $1 AND revoked_at IS NULL", [principal.id]);
      revoked = r.rowCount ?? 0;
    }
    const token = await issueToken(tx, principal.id, `owner-recovery ${new Date().toISOString()}`, null);
    return { tenantId: input.tenantId, principalId: principal.id, ownerName: principal.name, revokedTokens: revoked, token };
  });
}

/** Owner-only: add a principal to the caller's tenant and issue its first token. */
export async function createPrincipal(db: Db, caller: Principal, input: Record<string, unknown>) {
  requirePermission(caller, "admin");
  const name = text(input.name, "Name", 200);
  if (typeof input.role !== "string" || !ROLES.includes(input.role as Role)) throw badRequest("Role must be owner, operator or viewer");
  const role = input.role as Role;
  const agentId = input.agentId == null ? null : uuid(input.agentId, "agentId");
  if (agentId && role === "owner") throw badRequest("An agent principal must be an operator or viewer");
  return withTransaction(db, async (tx) => {
    if (agentId) {
      const agent = await tx.query("SELECT 1 FROM agents WHERE tenant_id = $1 AND id = $2", [caller.tenantId, agentId]);
      if (!agent.rowCount) throw notFound("Agent");
    }
    const row = await tx.query<{ id: string }>(
      "INSERT INTO principals (tenant_id, name, role, agent_id) VALUES ($1, $2, $3, $4) RETURNING id",
      [caller.tenantId, name, role, agentId],
    );
    const principalId = row.rows[0]!.id;
    const token = await issueToken(tx, principalId, "initial", null);
    return { principalId, tenantId: caller.tenantId, name, role, token, ...(agentId ? { agentId } : {}) };
  });
}

/** Owner-only: revoke every token of a principal in the caller's tenant. */
export async function revokePrincipalTokens(db: Db, caller: Principal, principalId: string): Promise<number> {
  requirePermission(caller, "admin");
  const result = await db.query(
    `UPDATE api_tokens t SET revoked_at = clock_timestamp()
       FROM principals p
      WHERE t.principal_id = p.id AND p.id = $1 AND p.tenant_id = $2 AND t.revoked_at IS NULL`,
    [principalId, caller.tenantId],
  );
  return result.rowCount ?? 0;
}

/**
 * Resolve a bearer token to a principal. Lookup is by SHA-256 of the presented
 * token through a unique index, so no secret is ever compared byte-by-byte.
 */
export async function authenticate(db: Db, authorization: string | undefined): Promise<Principal> {
  const match = /^Bearer (avx_[A-Za-z0-9_-]{43})$/.exec(authorization ?? "");
  if (!match) throw unauthorized();
  const { rows } = await db.query<{ principal_id: string; tenant_id: string; name: string; role: Role; agent_id: string | null; token_id: string }>(
    `SELECT p.id AS principal_id, p.tenant_id, p.name, p.role, p.agent_id, t.id AS token_id
       FROM api_tokens t JOIN principals p ON p.id = t.principal_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND p.enabled
        AND (p.agent_id IS NULL OR EXISTS (
          SELECT 1 FROM agents a WHERE a.tenant_id = p.tenant_id AND a.id = p.agent_id AND a.enabled
        ))
        AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())`,
    [hashToken(match[1]!)],
  );
  const row = rows[0];
  if (!row) throw unauthorized();
  // Best-effort usage stamp; never fails the request.
  db.query("UPDATE api_tokens SET last_used_at = clock_timestamp() WHERE id = $1", [row.token_id]).catch(() => undefined);
  return { principalId: row.principal_id, tenantId: row.tenant_id, name: row.name, role: row.role,
    ...(row.agent_id ? { agentId: row.agent_id } : {}) };
}
