import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { testDatabase, tenant } from "./helpers.ts";
import type { Db } from "../src/db/pool.ts";
import { authenticate, recoverOwner } from "../src/identity/principals.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(() => drop?.());

test("break-glass recovery issues a working owner token and can revoke the lost ones", async () => {
  const a = await tenant(db, "Recovery A");
  const b = await tenant(db, "Recovery B");

  const kept = await recoverOwner(db, { tenantId: a.principal.tenantId, revokeExisting: false });
  assert.equal(kept.revokedTokens, 0);
  assert.equal((await authenticate(db, "Bearer " + kept.token)).role, "owner");
  assert.equal((await authenticate(db, "Bearer " + a.token)).tenantId, a.principal.tenantId, "old token still valid");

  const rotated = await recoverOwner(db, { tenantId: a.principal.tenantId, revokeExisting: true });
  assert.equal(rotated.revokedTokens, 2);
  const owner = await authenticate(db, "Bearer " + rotated.token);
  assert.equal(owner.role, "owner");
  assert.equal(owner.tenantId, a.principal.tenantId);
  await assert.rejects(authenticate(db, "Bearer " + a.token));
  await assert.rejects(authenticate(db, "Bearer " + kept.token));

  // Another tenant is untouched.
  assert.equal((await authenticate(db, "Bearer " + b.token)).tenantId, b.principal.tenantId);
  await assert.rejects(recoverOwner(db, { tenantId: "00000000-0000-4000-8000-000000000000", revokeExisting: false }), /No enabled owner/);
  await assert.rejects(recoverOwner(db, { tenantId: "x'; DROP TABLE tenants; --", revokeExisting: false }), /UUID/);
});
