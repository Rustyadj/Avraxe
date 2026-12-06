import { createHash, randomBytes } from "node:crypto";
import type { Db, Queryable } from "../db/pool.ts";
import { withTransaction } from "../db/pool.ts";
import { badRequest, forbidden, unauthorized } from "../errors.ts";
import { text } from "../validate.ts";

export type Role = "owner" | "operator" | "viewer";
export const ROLES: readonly Role[] = ["owner", "operator", "viewer"];

export interface Principal {
  principalId: string;
  tenantId: string;
  name: string;
  role: Role;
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

/** Owner-only: add a principal to the caller's tenant and issue its first token. */
export async function createPrincipal(db: Db, caller: Principal, input: Record<string, unknown>) {
  requirePermission(caller, "admin");
  const name = text(input.name, "Name", 200);
  if (typeof input.role !== "string" || !ROLES.includes(input.role as Role)) throw badRequest("Role must be owner, operator or viewer");
  const role = input.role as Role;
  return withTransaction(db, async (tx) => {
    const row = await tx.query<{ id: string }>(
      "INSERT INTO principals (tenant_id, name, role) VALUES ($1, $2, $3) RETURNING id",
      [caller.tenantId, name, role],
    );
    const principalId = row.rows[0]!.id;
    const token = await issueToken(tx, principalId, "initial", null);
    return { principalId, tenantId: caller.tenantId, name, role, token };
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
  const { rows } = await db.query<{ principal_id: string; tenant_id: string; name: string; role: Role; token_id: string }>(
    `SELECT p.id AS principal_id, p.tenant_id, p.name, p.role, t.id AS token_id
       FROM api_tokens t JOIN principals p ON p.id = t.principal_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND p.enabled
        AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())`,
    [hashToken(match[1]!)],
  );
  const row = rows[0];
  if (!row) throw unauthorized();
  // Best-effort usage stamp; never fails the request.
  db.query("UPDATE api_tokens SET last_used_at = clock_timestamp() WHERE id = $1", [row.token_id]).catch(() => undefined);
  return { principalId: row.principal_id, tenantId: row.tenant_id, name: row.name, role: row.role };
}
