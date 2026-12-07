import { createHash } from "node:crypto";
import { observe, snapshot } from "../memory/memory.ts";
import { optionalText, text, uuid } from "../validate.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";

const now = { validAt: null, knownAt: null };
const key = ({ operationId }: OperationContext) => `capture:${operationId}`;
const unavailable = () => new OperationFailure({
  cause: "missing_knowledge", code: "NO_CAPTURE_RECEIPT", message: "There is no matching authorized memory or prior capture receipt",
});

export const captureCapability: Capability = {
  id: "memory.capture",
  description: "Durably capture an agent-private semantic memory and verify the committed version",
  validate(parameters) {
    return {
      content: text(parameters.content, "content"),
      source: text(parameters.source, "source", 500),
      factKey: optionalText(parameters.factKey, "factKey", 200),
    };
  },
  approaches: [
    {
      id: "idempotent-observe",
      description: "Write through the governed memory transaction using an operation-stable idempotency key",
      async research() { return { available: true, reason: "Private governed memory writes are registered" }; },
      async execute(parameters, context) {
        const result = await observe(context.db, context.principal, context.agentId,
          { ...parameters, idempotencyKey: key(context) }, null, context.authorizeWrite);
        return { versionId: result.id };
      },
    },
    {
      id: "recover-receipt",
      description: "Inspect the committed write receipt after an uncertain response",
      async research() { return { available: true, reason: "The write path maintains scoped receipts" }; },
      async execute(_parameters, context) {
        const { db, principal, agentId } = context;
        const { rows } = await db.query<{ memory_id: string }>(
          `SELECT memory_id FROM memory_observation_requests
            WHERE tenant_id = $1 AND agent_id = $2 AND principal_id = $3 AND request_key = $4`,
          [principal.tenantId, agentId, principal.principalId, key(context)],
        );
        if (!rows[0]) throw unavailable();
        return { versionId: rows[0].memory_id };
      },
    },
    {
      id: "reconcile-existing",
      description: "Check whether an exact private record already satisfies the acceptance criteria",
      async research() { return { available: true, reason: "The worker can read the authorized snapshot" }; },
      async execute(parameters, { db, principal, agentId }) {
        const visible = await snapshot(db, principal, agentId, now);
        const match = visible.find((row) => row.scope === "agent" && row.content === parameters.content
          && row.source === parameters.source && row.fact_key === parameters.factKey);
        if (!match) throw unavailable();
        return { versionId: match.id };
      },
    },
  ],
  verifier: {
    id: "committed-private-version",
    async check(parameters, candidate, { db, principal, agentId }) {
      const id = uuid(candidate.versionId, "versionId");
      const { rows } = await db.query<{ content: string; source: string; fact_key: string | null }>(
        `SELECT content, source, fact_key FROM memory_versions
          WHERE tenant_id = $1 AND agent_id = $2 AND id = $3 AND scope = 'agent' AND kind = 'semantic'
            AND recorded_to IS NULL AND tstzrange(valid_from, valid_to) @> statement_timestamp()`,
        [principal.tenantId, agentId, id],
      );
      const row = rows[0];
      if (!row || row.content !== parameters.content || row.source !== parameters.source || row.fact_key !== parameters.factKey) {
        throw new OperationFailure({ cause: "verification_failed", code: "CAPTURE_MISMATCH",
          message: "The committed private version did not satisfy the acceptance criteria" });
      }
      return { passed: true, facts: { versionId: id, contentSha256: createHash("sha256").update(row.content).digest("hex"), source: row.source } };
    },
  },
};
