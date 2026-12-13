import { exportCraft, importCraft } from "./craft.ts";
import type { Db } from "../db/pool.ts";
import { badRequest } from "../errors.ts";
import type { Principal } from "../identity/principals.ts";
import { requirePermission, requireTenantWide } from "../identity/principals.ts";
import { getAgent } from "../agents/agents.ts";
import { getAwareness, rebuildAwareness } from "./awareness.ts";
import { archiveMemory, eraseMemory, listErasures, restoreMemory, ERASURE_LIMITS } from "./forgetting.ts";
import { ingestionStatus, submitIngestion } from "./ingestion.ts";
import { agentsMarkdown, contradictionsList, expandEvidence, explore, exportMemory, importMemory, provenance, reproduceSnapshot, resolveContradiction } from "./knowledge.ts";
import { decideProcedure, exportProcedure, listProcedures, memoryFeedback, proposeProcedure, valueReport } from "./procedures.ts";
import { runNow } from "./worker.ts";

const ID = "([0-9a-fA-F-]{36})";
const ok = (body: unknown, status = 200) => ({ status, body });
interface Ctx { principal: Principal; params: string[]; query: URLSearchParams; body: () => Promise<Record<string, unknown>> }
export interface CognitionRoute { method: string; pattern: RegExp; handler: (ctx: Ctx) => Promise<{ status: number; body: unknown }> }

const agentPath = (suffix: string) => new RegExp(`^/api/agents/${ID}/${suffix}$`);

export function cognitionRoutes(db: Db): CognitionRoute[] {
  return [
    { method: "GET", pattern: agentPath("awareness"), handler: async ({ principal, params, query }) =>
      ok(await getAwareness(db, principal, params[0]!, { verify: query.get("verify") === "true" })) },
    { method: "POST", pattern: agentPath("awareness/rebuild"), handler: async ({ principal, params }) => {
      requirePermission(principal, "write");
      return ok(await rebuildAwareness(db, principal, params[0]!));
    } },
    { method: "GET", pattern: agentPath("memory/explore"), handler: async ({ principal, params, query }) => ok(await explore(db, principal, params[0]!, query)) },
    { method: "POST", pattern: agentPath("memory/ingest"), handler: async ({ principal, params, body }) =>
      ok(await submitIngestion(db, principal, params[0]!, await body()), 202) },
    { method: "GET", pattern: agentPath("memory/ingestion"), handler: async ({ principal, params, query }) =>
      ok(await ingestionStatus(db, principal, params[0]!, Number(query.get("limit") ?? 50) || 50)) },
    { method: "POST", pattern: agentPath(`memory/${ID}/archive`), handler: async ({ principal, params, body }) =>
      ok(await archiveMemory(db, principal, params[0]!, params[1]!, await body())) },
    { method: "POST", pattern: agentPath(`memory/${ID}/restore`), handler: async ({ principal, params }) =>
      ok(await restoreMemory(db, principal, params[0]!, params[1]!)) },
    { method: "POST", pattern: agentPath(`memory/${ID}/erase`), handler: async ({ principal, params, body }) =>
      ok({ ...(await eraseMemory(db, principal, params[0]!, params[1]!, await body())), limitations: ERASURE_LIMITS }) },
    { method: "GET", pattern: agentPath("memory/erasures"), handler: async ({ principal, params }) => ok(await listErasures(db, principal, params[0]!)) },
    { method: "POST", pattern: agentPath(`memory/${ID}/feedback`), handler: async ({ principal, params, body }) =>
      ok(await memoryFeedback(db, principal, params[0]!, params[1]!, await body())) },
    { method: "GET", pattern: agentPath(`memory/${ID}/evidence`), handler: async ({ principal, params }) =>
      ok(await expandEvidence(db, principal, params[0]!, params[1]!)) },
    { method: "GET", pattern: agentPath(`memory/${ID}/provenance`), handler: async ({ principal, params }) =>
      ok(await provenance(db, principal, params[0]!, params[1]!)) },
    { method: "GET", pattern: agentPath(`context-snapshots/${ID}`), handler: async ({ principal, params }) =>
      ok(await reproduceSnapshot(db, principal, params[0]!, params[1]!)) },
    { method: "GET", pattern: agentPath("memory/contradictions"), handler: async ({ principal, params, query }) =>
      ok(await contradictionsList(db, principal, params[0]!, query.get("status"))) },
    { method: "POST", pattern: agentPath(`memory/contradictions/${ID}/resolve`), handler: async ({ principal, params, body }) =>
      ok(await resolveContradiction(db, principal, params[0]!, params[1]!, await body())) },
    { method: "GET", pattern: agentPath("memory/export"), handler: async ({ principal, params, query }) =>
      ok(await exportMemory(db, principal, params[0]!, { projectKey: query.get("project") })) },
    { method: "POST", pattern: agentPath("memory/import"), handler: async ({ principal, params, body }) =>
      ok(await importMemory(db, principal, params[0]!, await body()), 202) },
    { method: "GET", pattern: agentPath("agents-md"), handler: async ({ principal, params, query }) =>
      ok({ markdown: await agentsMarkdown(db, principal, params[0]!, query.get("project")) }) },
    { method: "GET", pattern: agentPath("memory/value"), handler: async ({ principal, params }) => ok(await valueReport(db, principal, params[0]!)) },
    { method: "GET", pattern: agentPath("procedures"), handler: async ({ principal, params }) => ok(await listProcedures(db, principal, params[0]!)) },
    { method: "GET", pattern: agentPath(`procedures/${ID}/craft`), handler: async ({ principal, params }) =>
      ok(await exportCraft(db, principal, params[0]!, params[1]!)) },
    { method: "POST", pattern: agentPath("crafts/import"), handler: async ({ principal, params, body }) =>
      ok(await importCraft(db, principal, params[0]!, await body()), 202) },
    { method: "GET", pattern: agentPath(`procedures/${ID}/export`), handler: async ({ principal, params }) =>
      ok(await exportProcedure(db, principal, params[0]!, params[1]!)) },
    { method: "POST", pattern: agentPath("procedures"), handler: async ({ principal, params, body }) =>
      ok(await proposeProcedure(db, principal, params[0]!, await body()), 201) },
    { method: "POST", pattern: new RegExp(`^/api/procedures/${ID}/decision$`), handler: async ({ principal, params, body }) =>
      ok(await decideProcedure(db, principal, params[0]!, await body())) },
    { method: "POST", pattern: agentPath("cognition/run"), handler: async ({ principal, params, body }) => {
      requirePermission(principal, "admin");
      requireTenantWide(principal);
      const b = await body();
      if (b.kind !== "dream" && b.kind !== "decay") throw badRequest("kind must be dream or decay");
      await getAgent(db, principal, params[0]!);
      return ok(await runNow(db, principal.tenantId, params[0]!, b.kind));
    } },
    { method: "GET", pattern: agentPath("cognition/runs"), handler: async ({ principal, params }) => {
      await getAgent(db, principal, params[0]!);
      const { rows } = await db.query(
        `SELECT id, kind, status, worker, stats, error, started_at, finished_at FROM cognitive_runs
          WHERE tenant_id = $1 AND agent_id = $2 ORDER BY started_at DESC LIMIT 50`, [principal.tenantId, params[0]]);
      return ok(rows);
    } },
  ];
}
