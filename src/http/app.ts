import { boundedAudio, type VoiceProvider } from "../communications/voice.ts";
import { communicationsStatus, receiveTelnyx, sendSms, type TelnyxConfig } from "../communications/telnyx.ts";
import { claimObjective, createObjective, objectiveDetails, objectiveInbox, reportObjectiveFailure, reportObjectiveProgress, submitObjectivePlan } from "../intelligence/objectives.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Db } from "../db/pool.ts";
import { schemaIsCurrent } from "../db/migrate.ts";
import { recoveryMetrics } from "../recovery/metrics.ts";
import { AppError, badRequest, notFound } from "../errors.ts";
import { authenticate, createPrincipal, revokePrincipalTokens, requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { configureAgent, changeAgentModel, createAgent, getAgent, listAgents } from "../agents/agents.ts";
import { proseContradictions } from "../memory/contradictions.ts";
import { correct, entityKey, experienceCalibration, history, listExperiences, observe, promoteExperience, recordExperience, snapshot } from "../memory/memory.ts";
import { recall, type RetrievalProfile } from "../memory/retrieval.ts";
import { checkpoint, checkpointHistory, getCheckpoint, THREAD_KEY_PATTERN, unfinishedThreads } from "../intelligence/threads.ts";
import { graphView, knowledgeGraph } from "../memory/graph.ts";
import { agentKnowledgeTimeline } from "../memory/knowledge-timeline.ts";
import { consoleAssets } from "./console-assets.ts";
import type { Embedder } from "../memory/embeddings.ts";
import { latestEvents, readEvents } from "../events/outbox.ts";
import { cancelTask, enqueueChat, getTask, listTasks, runtimeFailureHistory, TERMINAL, type Task } from "../execution/tasks.ts";
import { createCapabilityRegistry } from "../operations/capabilities.ts";
import { assignOperation, enqueueOperation, operationDetails, operationSchedules, pauseOperationSchedule, scheduleOperation, promoteOperationProcedure, reauthorizeOperation, unfinishedOperations } from "../operations/kernel.ts";
import type { CapabilityRegistry } from "../operations/registry.ts";
import type { RuntimeRegistry } from "../runtimes/runtime.ts";
import { instant, object, text, uuid } from "../validate.ts";
import { deviceRoutes, handleDeviceLink } from "../devices/http.ts";
import { getWorkstation, operateDesktop, provisionWorkstation, streamTerminal, type WorkstationProvider } from "../workstations/workstations.ts";
import { importKnowledgeRevision, knowledgeImports, knowledgeProjection, recordKnowledgeRevision, knowledgeRevisions } from "../cognition/git-knowledge.ts";
import { cognitionRoutes } from "../cognition/http.ts";
import { createVoiceGateway } from "../integrations/voice-gateway.ts";
import { listProviderModels, type ProviderConfig } from "../runtimes/providers.ts";
import { closeEngagement, createEngagement, engagementReport, listActivity, listEngagements, reportFinding, runAssessmentCommand, verifyFinding, type AssessmentRunner } from "../security/engagements.ts";

export interface AppDeps {
  db: Db;
  registry: RuntimeRegistry;
  capabilities?: CapabilityRegistry;
  workstations?: WorkstationProvider;
  telnyx?: TelnyxConfig;
  voice?: VoiceProvider;
  embedder: Embedder | null;
  /** Named model providers (AVRAXE_MODEL_PROVIDERS_FILE), for the owner's model catalog. */
  modelProviders?: ProviderConfig[];
  /** Scoped Kali workstation for authorized security engagements. */
  assessments?: AssessmentRunner;
  vectorMaxDistance: number;
  retrievalProfile?: RetrievalProfile;
  chatWaitMs: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** Native runtime bridge health URL, reported by the voice gateway's system status. */
  bridgeHealthUrl?: string | null;
  /** Host operations service (owner shell, ICFOps, ICFScope) for the ChatGPT gateway. */
  hostOps?: { url: string; apiKey: string } | null;
  /** This server's own API, for the gateway's os_api_request tool. */
  selfApiUrl?: string | null;
  /** True once shutdown has begun: /readyz reports 503 so load balancers stop routing here. */
  isDraining?: () => boolean;
}

const MAX_BODY = 64 * 1024;
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
/** The console runs only same-origin code: no inline script or style, no third-party origin. */
const CONSOLE_CSP = "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const CONNECTOR_FILES: Record<string, { file: string; type: string }> = {
  "/connector/avraxe-connector.mjs": { file: "avraxe-connector.mjs", type: "text/javascript; charset=utf-8" },
  "/connector/install-linux.sh": { file: "install-linux.sh", type: "text/x-shellscript; charset=utf-8" },
  "/connector/install-windows.ps1": { file: "install-windows.ps1", type: "text/plain; charset=utf-8" },
};

type Handler = (ctx: Context) => Promise<{ status: number; body: unknown }>;
interface Context {
  principal: Principal;
  params: string[];
  thread: string | undefined;
  query: URLSearchParams;
  body: () => Promise<Record<string, unknown>>;
  hasBody: boolean;
}
interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
}

const ID = "([0-9a-fA-F-]{36})";
const THREAD = `(?<thread>${THREAD_KEY_PATTERN})`;
const ok = (body: unknown, status = 200) => ({ status, body });
const publicTask = ({ lease_token: _token, ...task }: Task) => task;

async function readJson(req: IncomingMessage, allowMissingType = false): Promise<Record<string, unknown>> {
  const type = req.headers["content-type"] ?? "";
  if (!type.startsWith("application/json") && !(allowMissingType && type === "")) throw new AppError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request too large");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    return object(raw ? JSON.parse(raw) : {});
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw badRequest("Body is not valid JSON");
  }
}

const timePoint = (validAt: unknown, knownAt: unknown) => ({ validAt: instant(validAt, "validAt"), knownAt: instant(knownAt, "knownAt") });

export function createApp(deps: AppDeps): Server {
  const { db, registry } = deps;
  const capabilities = deps.capabilities ?? createCapabilityRegistry();
  const assets = consoleAssets();
  const log = deps.log ?? ((message, fields) => console.log(JSON.stringify({ level: "info", message, ...fields })));
  const retrievalOptions = { embedder: deps.embedder, maxVectorDistance: deps.vectorMaxDistance, profile: deps.retrievalProfile ?? "balanced" };

  const handleMcp = createVoiceGateway({ db, registry, capabilities, workstations: deps.workstations, embedder: deps.embedder, vectorMaxDistance: deps.vectorMaxDistance,
    retrievalProfile: deps.retrievalProfile ?? "balanced", bridgeHealthUrl: deps.bridgeHealthUrl ?? null,
    hostOps: deps.hostOps ?? null, selfApiUrl: deps.selfApiUrl ?? null, log });

  async function awaitTask(principal: Principal, task: Task, waitMs: number): Promise<Task> {
    const deadline = Date.now() + waitMs;
    let current = task;
    while (!TERMINAL.includes(current.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      current = await getTask(db, principal, task.id);
    }
    return current;
  }

  const routes: Route[] = [
    ...(deviceRoutes(db) as Route[]),
    ...(cognitionRoutes(db) as Route[]),
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/communications$`), handler: async ({ principal,params }) =>
      ok(await communicationsStatus(db,principal,params[0]!,deps.telnyx)) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/communications/sms$`), handler: async ({ principal,params,body }) =>
      ok(await sendSms(db,principal,params[0]!,await body(),deps.telnyx),202) },
    { method: "GET", pattern: /^\/api\/me$/, handler: async ({ principal }) => ok(principal) },
    { method: "GET", pattern: /^\/api\/agents$/, handler: async ({ principal }) => ok(await listAgents(db, principal)) },
    { method: "POST", pattern: /^\/api\/agents$/, handler: async ({ principal, body }) => ok(await createAgent(db, principal, await body()), 201) },
    { method: "PATCH", pattern: new RegExp(`^/api/agents/${ID}$`), handler: async ({ principal, params, body }) =>
      ok(await configureAgent(db, principal, params[0]!, await body())) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/workstation$`), handler: async ({ principal, params }) =>
      ok({ configured: Boolean(deps.workstations), workstation: await getWorkstation(db, principal, params[0]!) }) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/workstation$`), handler: async ({ principal, params, body }) =>
      ok(await provisionWorkstation(db, principal, params[0]!, await body(), deps.workstations), 201) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/workstation/desktop$`), handler: async ({ principal, params }) =>
      ok(await operateDesktop(db, principal, params[0]!, deps.workstations)) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/workstation/desktop$`), handler: async ({ principal, params, body }) => {
      await operateDesktop(db, principal, params[0]!, deps.workstations, await body());
      return ok({ accepted: true });
    } },
    // Authorized security assessments (src/security/engagements.ts).
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/security/engagements$`), handler: async ({ principal, params, body }) =>
      ok(await createEngagement(db, principal, params[0]!, await body()), 201) },
    { method: "GET", pattern: /^\/api\/security\/engagements$/, handler: async ({ principal }) => ok(await listEngagements(db, principal)) },
    { method: "GET", pattern: new RegExp(`^/api/security/engagements/${ID}$`), handler: async ({ principal, params }) =>
      ok(await engagementReport(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/security/engagements/${ID}/(close|revoke)$`), handler: async ({ principal, params }) =>
      ok(await closeEngagement(db, principal, params[0]!, params[1] === "revoke")) },
    { method: "POST", pattern: new RegExp(`^/api/security/engagements/${ID}/commands$`), handler: async ({ principal, params, body }) =>
      ok(await runAssessmentCommand(db, principal, params[0]!, (await body()).command, deps.assessments), 201) },
    { method: "GET", pattern: new RegExp(`^/api/security/engagements/${ID}/activity$`), handler: async ({ principal, params }) =>
      ok(await listActivity(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/security/engagements/${ID}/findings$`), handler: async ({ principal, params, body }) =>
      ok(await reportFinding(db, principal, params[0]!, await body()), 201) },
    { method: "POST", pattern: new RegExp(`^/api/security/engagements/${ID}/findings/${ID}/verification$`), handler: async ({ principal, params, body }) =>
      ok(await verifyFinding(db, principal, params[0]!, params[1]!, await body())) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/knowledge/projection$`), handler: async ({ principal, params, query }) =>
      ok(await knowledgeProjection(db, principal, params[0]!, query.get("project"))) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/knowledge/revisions$`), handler: async ({ principal, params, body }) =>
      ok(await recordKnowledgeRevision(db, principal, params[0]!, await body()), 201) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/knowledge/revisions$`), handler: async ({ principal, params }) =>
      ok(await knowledgeRevisions(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/knowledge/imports$`), handler: async ({ principal, params, body }) =>
      ok(await importKnowledgeRevision(db, principal, params[0]!, await body()), 202) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/knowledge/imports$`), handler: async ({ principal, params }) =>
      ok(await knowledgeImports(db, principal, params[0]!)) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/principals$`), handler: async ({ principal, params }) => {
      requirePermission(principal, "admin");
      requireTenantWide(principal);
      await getAgent(db, principal, params[0]!);
      return ok((await db.query(`SELECT p.id,p.name,p.role,p.enabled, EXISTS(SELECT 1 FROM api_tokens t WHERE t.principal_id=p.id
        AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>clock_timestamp())) AS credential_active
        FROM principals p WHERE p.tenant_id=$1 AND p.agent_id=$2 ORDER BY p.created_at`, [principal.tenantId,params[0]])).rows);
    } },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}$`), handler: async ({ principal, params }) => ok(await getAgent(db, principal, params[0]!)) },
    {
      method: "GET",
      pattern: new RegExp(`^/api/agents/${ID}/memory$`),
      handler: async ({ principal, params, query }) => ok(await snapshot(db, principal, params[0]!, timePoint(query.get("validAt"), query.get("knownAt")))),
    },
    // Models each configured provider reports, and which have owner-configured prices. Never a built-in list.
    { method: "GET", pattern: /^\/api\/model-providers$/, handler: async ({ principal }) => {
      requirePermission(principal, "admin");
      return ok({ providers: await Promise.all((deps.modelProviders ?? []).map((p) => listProviderModels(p))) });
    } },
    { method: "PATCH", pattern: new RegExp(`^/api/agents/${ID}/model$`),
      handler: async ({ principal, params, body }) => ok(await changeAgentModel(db, principal, params[0]!, await body())) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/memory/contradictions$`),
      handler: async ({ principal, params, body }) => {
        const b = await body();
        return ok(await proseContradictions(db, principal, params[0]!, text(b.content, "content"), timePoint(b.validAt, b.knownAt)));
      } },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/memory$`), handler: async ({ principal, params, body }) => ok(await observe(db, principal, params[0]!, await body()), 201) },
    {
      method: "POST",
      pattern: new RegExp(`^/api/agents/${ID}/memory/${ID}/correct$`),
      handler: async ({ principal, params, body }) => ok(await correct(db, principal, params[0]!, uuid(params[1], "memory id"), await body()), 201),
    },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/history$`), handler: async ({ principal, params }) => ok(await history(db, principal, params[0]!)) },
    {
      method: "GET",
      pattern: new RegExp(`^/api/agents/${ID}/graph$`),
      handler: async ({ principal, params, query }) => ok(await graphView(db, principal, params[0]!, timePoint(query.get("validAt"), query.get("knownAt")))),
    },
    // Sentinel's timeline contract: the whole authorized history, so scrubbing never round-trips.
    {
      method: "GET",
      pattern: new RegExp(`^/api/agents/${ID}/graph/timeline$`),
      handler: async ({ principal, params }) => ok(await agentKnowledgeTimeline(db, principal, params[0]!)),
    },
    {
      method: "GET",
      pattern: new RegExp(`^/api/agents/${ID}/knowledge-graph$`),
      handler: async ({ principal, params, query }) => {
        const entity = query.get("entity");
        return ok(await knowledgeGraph(db, principal, params[0]!, timePoint(query.get("validAt"), query.get("knownAt")),
          entity === null ? null : entityKey(entity)));
      },
    },
    {
      method: "POST",
      pattern: new RegExp(`^/api/agents/${ID}/recall$`),
      handler: async ({ principal, params, body }) => {
        const b = await body();
        return ok(await recall(db, principal, params[0]!, b.query, timePoint(b.validAt, b.knownAt), retrievalOptions));
      },
    },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/threads$`),
      handler: async ({ principal, params }) => ok(await unfinishedThreads(db, principal, params[0]!)) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/threads/${THREAD}$`),
      handler: async ({ principal, params, thread }) => ok(await getCheckpoint(db, principal, params[0]!, thread!)) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/threads/${THREAD}/history$`),
      handler: async ({ principal, params, thread }) => ok(await checkpointHistory(db, principal, params[0]!, thread!)) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/threads/${THREAD}$`),
      handler: async ({ principal, params, thread, body }) => {
        const saved = await checkpoint(db, principal, params[0]!, thread!, await body());
        return ok(saved.checkpoint, saved.created ? 201 : 200);
      } },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/experiences$`), handler: async ({ principal, params }) => ok(await listExperiences(db, principal, params[0]!)) },
    {
      method: "POST",
      pattern: new RegExp(`^/api/agents/${ID}/experiences$`),
      handler: async ({ principal, params, body }) => ok(await recordExperience(db, principal, params[0]!, await body()), 201),
    },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/experiences/calibration$`),
      handler: async ({ principal, params }) => ok(await experienceCalibration(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/experiences/${ID}/promote$`),
      handler: async ({ principal, params, body }) => ok(await promoteExperience(db, principal, params[0]!, params[1]!, await body()), 201) },
    { method: "GET", pattern: /^\/api\/operations\/capabilities$/, handler: async ({ principal }) => {
      requirePermission(principal, "read");
      return ok(capabilities.list(principal));
    } },
    { method: "POST", pattern: /^\/api\/operations\/assign$/, handler: async ({ principal, body }) => {
      const { task, created } = await assignOperation(db, capabilities, principal, await body());
      return ok(publicTask(task), created ? 202 : 200);
    } },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/operations$`), handler: async ({ principal, params, body }) => {
      const { task, created } = await enqueueOperation(db, capabilities, principal, params[0]!, await body());
      return ok(publicTask(task), created ? 202 : 200);
    } },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/operation-schedules$`), handler: async ({ principal, params, body }) =>
      ok(await scheduleOperation(db, capabilities, principal, params[0]!, await body()), 201) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/operation-schedules$`), handler: async ({ principal, params }) =>
      ok(await operationSchedules(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/operation-schedules/${ID}/pause$`), handler: async ({ principal, params }) =>
      ok(await pauseOperationSchedule(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/agents/${ID}/objectives$`), handler: async ({ principal, params, body }) =>
      ok(await createObjective(db, capabilities, principal, params[0]!, await body()), 201) },
    { method: "GET", pattern: /^\/api\/objectives$/, handler: async ({ principal, query }) =>
      ok(await objectiveInbox(db, principal, query.get("history") === "1")) },
    { method: "GET", pattern: new RegExp(`^/api/objectives/${ID}$`), handler: async ({ principal, params }) =>
      ok(await objectiveDetails(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/objectives/${ID}/claim$`), handler: async ({ principal, params, body, hasBody }) =>
      ok(await claimObjective(db, principal, params[0]!, hasBody ? (await body()).client : undefined)) },
    { method: "POST", pattern: new RegExp(`^/api/objectives/${ID}/failure$`), handler: async ({ principal, params, body }) =>
      ok(await reportObjectiveFailure(db, principal, params[0]!, await body())) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/recovery/metrics$`), handler: async ({ principal, params }) =>
      ok(await recoveryMetrics(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/objectives/${ID}/progress$`), handler: async ({ principal, params, body }) =>
      ok(await reportObjectiveProgress(db, principal, params[0]!, await body())) },
    { method: "POST", pattern: new RegExp(`^/api/objectives/${ID}/plan$`), handler: async ({ principal, params, body }) =>
      ok(await submitObjectivePlan(db, capabilities, principal, params[0]!, await body()), 202) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/operations/unfinished$`), handler: async ({ principal, params }) =>
      ok(await unfinishedOperations(db, principal, params[0]!)) },
    { method: "GET", pattern: new RegExp(`^/api/operations/${ID}$`), handler: async ({ principal, params }) =>
      ok(await operationDetails(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/operations/${ID}/promote$`), handler: async ({ principal, params }) =>
      ok(await promoteOperationProcedure(db, principal, params[0]!), 201) },
    { method: "POST", pattern: new RegExp(`^/api/operations/${ID}/reauthorize$`), handler: async ({ principal, params }) =>
      ok(publicTask(await reauthorizeOperation(db, principal, params[0]!)), 202) },
    { method: "GET", pattern: new RegExp(`^/api/agents/${ID}/tasks$`), handler: async ({ principal, params }) => ok((await listTasks(db, principal, params[0]!)).map(publicTask)) },
    {
      method: "POST",
      pattern: new RegExp(`^/api/agents/${ID}/tasks$`),
      handler: async ({ principal, params, body }) => {
        const { task, created } = await enqueueChat(db, registry, principal, params[0]!, await body());
        return ok(publicTask(task), created ? 202 : 200);
      },
    },
    {
      // Conversational convenience over the durable path: queue, then wait a bounded time.
      method: "POST",
      pattern: new RegExp(`^/api/agents/${ID}/chat$`),
      handler: async ({ principal, params, body }) => {
        const { task } = await enqueueChat(db, registry, principal, params[0]!, await body());
        const done = await awaitTask(principal, task, deps.chatWaitMs);
        if (done.status === "succeeded") return ok({ agentId: done.agent_id, taskId: done.id, answer: done.output!.answer, injected: done.output!.injected });
        if (TERMINAL.includes(done.status)) throw new AppError(502, "TASK_" + done.status.toUpperCase(), done.error ?? `Task ${done.status}`, { taskId: done.id });
        return ok({ agentId: done.agent_id, taskId: done.id, status: done.status }, 202);
      },
    },
    { method: "GET", pattern: new RegExp(`^/api/tasks/${ID}$`), handler: async ({ principal, params }) => ok(publicTask(await getTask(db, principal, params[0]!))) },
    { method: "GET", pattern: new RegExp(`^/api/tasks/${ID}/failures$`), handler: async ({ principal, params }) =>
      ok(await runtimeFailureHistory(db, principal, params[0]!)) },
    { method: "POST", pattern: new RegExp(`^/api/tasks/${ID}/cancel$`), handler: async ({ principal, params }) => ok(publicTask(await cancelTask(db, principal, params[0]!))) },
    {
      method: "GET",
      pattern: /^\/api\/events$/,
      handler: async ({ principal, query }) => {
        requirePermission(principal, "read");
        requireTenantWide(principal);
        // ?latest=N starts a live cursor at the tail; ?after= continues from a cursor.
        if (query.has("latest")) return ok(await latestEvents(db, principal.tenantId, Number(query.get("latest")) || 50));
        return ok(await readEvents(db, principal.tenantId, query.get("after") ?? "0:0", Number(query.get("limit") ?? 100) || 100));
      },
    },
    { method: "POST", pattern: /^\/api\/principals$/, handler: async ({ principal, body }) => ok(await createPrincipal(db, principal, await body()), 201) },
    {
      method: "POST",
      pattern: new RegExp(`^/api/principals/${ID}/revoke$`),
      handler: async ({ principal, params }) => ok({ revoked: await revokePrincipalTokens(db, principal, params[0]!) }),
    },
  ];

  function send(res: ServerResponse, status: number, body: unknown, requestId: string) {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "X-Request-Id": requestId });
    res.end(JSON.stringify(body));
  }

  async function handle(req: IncomingMessage, res: ServerResponse, requestId: string) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true }, requestId);
    if (method === "GET" && url.pathname === "/readyz") {
      if (deps.isDraining?.()) return send(res, 503, { ready: false, draining: true }, requestId);
      const ready = await db.query("SELECT 1").then(() => schemaIsCurrent(db)).catch(() => false);
      return send(res, ready ? 200 : 503, { ready }, requestId);
    }
    const asset = method === "GET" && !url.pathname.startsWith("/api/") ? await assets(url.pathname) : null;
    if (asset) {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": asset.type, "Content-Security-Policy": CONSOLE_CSP });
      return res.end(asset.body);
    }
    // Desktop connector downloads (public code, no secrets): the program and its installers.
    const download = method === "GET" ? CONNECTOR_FILES[url.pathname] : undefined;
    if (download) {
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": download.type, "Content-Disposition": `attachment; filename="${download.file}"` });
      return res.end(await readFile(new URL(`../../connector/${download.file}`, import.meta.url)));
    }
    // ChatGPT voice gateway: stateless Streamable HTTP MCP (src/integrations/voice-gateway.ts).
    if (url.pathname === "/mcp") {
      if (method !== "POST") {
        res.writeHead(405, { ...SECURITY_HEADERS, Allow: "POST", "Content-Type": "application/json", "X-Request-Id": requestId });
        return res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
      }
      // MCP bodies are always JSON; a relay that drops Content-Type is served, not refused with 415.
      return handleMcp(req, res, await readJson(req, true));
    }
    if (!url.pathname.startsWith("/api/")) throw notFound("Route");
    // Desktop connectors authenticate by device signature, not bearer token.
    const linked = await handleDeviceLink(db, req, url.pathname, method, () => res.destroyed || req.socket.destroyed);
    if (linked) return send(res, linked.status, linked.body, requestId);

    if (url.pathname === "/api/telephony/telnyx") {
      if (method !== "POST") throw new AppError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      if (!deps.telnyx) throw notFound("Route");
      return send(res, 200, await receiveTelnyx(db, deps.telnyx, req), requestId);
    }

    const voice = new RegExp(`^/api/agents/${ID}/voice/(transcribe|speech)$`).exec(url.pathname);
    if (voice) {
      if (method !== "POST") throw new AppError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      const principal = await authenticate(db, req.headers.authorization);
      requirePermission(principal, "write");
      const agent = await getAgent(db, principal, uuid(voice[1], "agent"));
      if (!agent.enabled || !deps.voice || agent.communications.channel !== "voice") throw notFound("Enabled agent voice");
      if (voice[2] === "transcribe") {
        const mime = (req.headers["content-type"] ?? "").split(";")[0]!.trim();
        const audio = await boundedAudio(req, 4 * 1024 * 1024);
        return send(res, 200, { text: await deps.voice.transcribe(audio, mime) }, requestId);
      }
      const { taskId } = await readJson(req);
      const task = await getTask(db, principal, uuid(taskId, "chat task"));
      if (task.agent_id !== agent.id || task.kind !== "chat" || task.status !== "succeeded" || !task.output?.answer) {
        throw notFound("Completed agent reply");
      }
      if (!agent.communications.voice) throw badRequest("Configure a voice for this agent");
      const audio = await deps.voice.speak(task.output.answer, agent.communications.voice);
      res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "audio/mpeg", "X-Request-Id": requestId });
      return res.end(audio);
    }

    const terminal = new RegExp(`^/api/agents/${ID}/workstation/terminal$`).exec(url.pathname);
    if (terminal) {
      if (method !== "POST") throw new AppError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      const principal = await authenticate(db, req.headers.authorization);
      const input = await readJson(req);
      return streamTerminal(db, principal, uuid(terminal[1], "agent"), input.command, res, deps.workstations);
    }

    const candidates = routes.filter((r) => r.pattern.test(url.pathname));
    const route = candidates.find((r) => r.method === method);
    if (!route) throw candidates.length ? new AppError(405, "METHOD_NOT_ALLOWED", "Method not allowed") : notFound("Route");
    const principal = await authenticate(db, req.headers.authorization);
    const match = route.pattern.exec(url.pathname)!;
    const thread = match.groups?.thread;
    const params = match.slice(1, thread ? -1 : undefined).map((p) => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p)) throw notFound("Resource");
      return p.toLowerCase();
    });
    const result = await route.handler({ principal, params, thread, query: url.searchParams, hasBody: Boolean(req.headers["content-type"] || req.headers["transfer-encoding"] || Number(req.headers["content-length"])), body: () => readJson(req) });
    send(res, result.status, result.body, requestId);
  }

  return createServer((req, res) => {
    const requestId = randomUUID();
    const started = performance.now();
    handle(req, res, requestId)
      .catch((error: unknown) => {
        if (res.headersSent) return void res.end();
        if (error instanceof AppError) {
          return send(res, error.status, { error: error.message, code: error.code, ...(error.details ?? {}) }, requestId);
        }
        // Unexpected: log the detail, return nothing internal.
        log("request failed", { requestId, error: error instanceof Error ? error.stack : String(error) });
        send(res, 500, { error: "Internal error", requestId }, requestId);
      })
      .finally(() => {
        if (req.url?.startsWith("/api/") || req.url === "/mcp") {
          log("request", { requestId, method: req.method, path: req.url.split("?")[0], status: res.statusCode, ms: Math.round(performance.now() - started) });
        }
      });
  });
}
