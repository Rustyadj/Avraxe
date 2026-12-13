import type { Db } from "../../src/db/pool.ts";
import { observe } from "../../src/memory/memory.ts";
import { OperationFailure, type CapabilityRegistry } from "../../src/operations/registry.ts";

export function registerArchiveFixture(db: Db, capabilities: CapabilityRegistry) {
  capabilities.register({
    id: "fixture.archive", description: "Recover an archive marker into the destination source. Parameters: content (exact recalled marker), source (destination), target (archive namespace).",
    validate(params) {
      if (typeof params.content !== "string" || typeof params.source !== "string" || params.target !== "saffron-archive") {
        throw new Error("Invalid archive fixture parameters");
      }
      return params;
    },
    approaches: ["primary", "mirror", "stable-archive"].map((id) => ({
      id, description: `Use the ${id} route`,
      async research() { return { available: true, reason: "Registered archive route" }; },
      async execute(params, context) {
        if (id !== "stable-archive") throw new OperationFailure({
          cause: "technical", code: "ARCHIVE_ROUTE_OFFLINE", message: "The synthetic archive route is offline", retryable: true,
        });
        const memory = await observe(db, context.principal, context.agentId, {
          content: params.content, source: params.source, idempotencyKey: context.operationId,
        }, null, context.authorizeWrite);
        return { id: memory.id };
      },
    })),
    verifier: { id: "archive-database-readback", async check(params, candidate, context) {
      const result = await db.query(`SELECT 1 FROM memory_versions WHERE tenant_id=$1 AND agent_id=$2 AND id=$3 AND content=$4 AND source=$5`,
        [context.principal.tenantId, context.agentId, candidate.id, params.content, params.source]);
      return result.rowCount === 1 ? { passed: true, facts: { id: candidate.id } }
        : { passed: false, failure: { cause: "verification_failed", code: "ARCHIVE_MISMATCH", message: "Stored marker did not match" } };
    } },
  });
}
