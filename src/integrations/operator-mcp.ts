import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { AppError, badRequest } from "../errors.ts";
import { classifyFailure } from "../operations/registry.ts";
import { object, text, uuid } from "../validate.ts";

const tools: Tool[] = [
  {
    name: "avraxe_capabilities",
    description: "Discover Avraxe's currently registered operator capabilities and verifiers.",
    inputSchema: { type: "object", additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "avraxe_take_the_wheel",
    description: "Queue an authorized Take the Wheel operation. Returns a durable task ID. Check avraxe_operation_status for the independently verified outcome.",
    inputSchema: {
      type: "object",
      properties: {
        objective: { type: "string", maxLength: 4000 },
        capability: { type: "string", maxLength: 100 },
        parameters: { type: "object", additionalProperties: true },
        parametersJson: { type: "string", maxLength: 12000, description: "JSON object alternative for clients that cannot pass arbitrary structured keys" },
        idempotencyKey: { type: "string", maxLength: 200 },
        threadKey: { type: "string", maxLength: 120 },
        dependsOn: { type: "array", maxItems: 32, items: { type: "string", format: "uuid" } },
        runAt: { type: "string", format: "date-time" },
      },
      required: ["objective", "capability", "idempotencyKey"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
  },
  {
    name: "avraxe_memory_recall",
    description: "Retrieve authorized private and organizational memories, optionally at historical valid and known instants.",
    inputSchema: {
      type: "object", properties: { query: { type: "string", maxLength: 4000 },
        validAt: { type: "string", format: "date-time" }, knownAt: { type: "string", format: "date-time" } },
      required: ["query"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "avraxe_unfinished_operations",
    description: "Find this agent's queued, running, or authorization-blocked operations and outstanding prerequisites.",
    inputSchema: { type: "object", additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "avraxe_objective_inbox",
    description: "Discover assigned objectives and resumable or interrupted planning sessions.",
    inputSchema: { type: "object", additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "avraxe_objective_status",
    description: "Inspect the objective, recorded progress, failure causes, and verified task references.",
    inputSchema: { type: "object", properties: { objectiveId: { type: "string", format: "uuid" } },
      required: ["objectiveId"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "avraxe_claim_objective",
    description: "Acquire a short-lived planning lease and receive the objective and prior step outcomes.",
    inputSchema: { type: "object", properties: { objectiveId: { type: "string", format: "uuid" } },
      required: ["objectiveId"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "avraxe_report_objective_failure",
    description: "Record a blocker observed by your planning client under its live lease. Report provider refusals explicitly.",
    inputSchema: { type: "object", properties: { objectiveId: { type: "string", format: "uuid" },
      leaseToken: { type: "string", format: "uuid" }, code: { type: "string",
        enum: ["PROVIDER_REFUSAL", "CLIENT_AUTH_FAILURE", "CLIENT_PERMISSION_FAILURE", "CLIENT_UNAVAILABLE",
          "CLIENT_EXECUTION_FAILURE", "CLIENT_NO_PLAN", "CLIENT_TIMEOUT", "CLIENT_INTENT_UNCLEAR"] } },
      required: ["objectiveId", "leaseToken", "code"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "avraxe_objective_progress",
    description: "Record a research or progress note and refresh a live planning lease.",
    inputSchema: { type: "object", properties: { objectiveId: { type: "string", format: "uuid" },
      leaseToken: { type: "string", format: "uuid" }, note: { type: "string", maxLength: 1000 } },
      required: ["objectiveId", "leaseToken", "note"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "avraxe_submit_objective_plan",
    description: "Commit an authorized plan. Each step is a key, objective, capability, parameters and optional dependsOn array of earlier step keys. Pass the array as JSON. The kernel selects eligible execution agents and independently verifies the goal.",
    inputSchema: { type: "object", properties: { objectiveId: { type: "string", format: "uuid" },
      leaseToken: { type: "string", format: "uuid" }, rationale: { type: "string", maxLength: 2000 },
      stepsJson: { type: "string", maxLength: 32000 } },
      required: ["objectiveId", "leaseToken", "rationale", "stepsJson"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "avraxe_operation_status",
    description: "Read the operation's persisted phase, recovery history and verification evidence by task ID.",
    inputSchema: { type: "object", properties: { taskId: { type: "string", format: "uuid" } }, required: ["taskId"], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
];

function apiOrigin(value: string | undefined): URL {
  const url = new URL(value ?? "http://127.0.0.1:3000");
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("AVRAXE_API_URL must be an HTTPS origin or a loopback HTTP origin");
  }
  return url;
}

function operationParameters(args: Record<string, unknown>): Record<string, unknown> {
  if ((args.parameters === undefined) === (args.parametersJson === undefined)) {
    throw badRequest("Provide exactly one of parameters and parametersJson");
  }
  if (args.parametersJson === undefined) return object(args.parameters);
  const serialized = text(args.parametersJson, "parametersJson", 12000);
  let value: unknown;
  try { value = JSON.parse(serialized); }
  catch { throw badRequest("parametersJson must be a JSON object"); }
  return object(value);
}

export async function serveOperatorMcp(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const origin = apiOrigin(env.AVRAXE_API_URL);
  const token = env.AVRAXE_AGENT_TOKEN;
  if (!token || !/^avx_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Set AVRAXE_AGENT_TOKEN to an agent-bound bearer token");

  const request = async (path: string, signal: AbortSignal, input?: Record<string, unknown>): Promise<unknown> => {
    const response = await fetch(new URL(path, origin), {
      method: input ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(input ? { "content-type": "application/json" } : {}) },
      body: input ? JSON.stringify(input) : undefined,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    const value: unknown = await response.json();
    if (!response.ok) {
      const failure = object(value);
      throw new AppError(response.status, typeof failure.code === "string" ? failure.code : "API_ERROR",
        typeof failure.error === "string" ? failure.error : "Avraxe could not accept the request");
    }
    return value;
  };

  const server = new Server({ name: "avraxe-operator", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    try {
      const identity = object(await request("/api/me", signal));
      if (!identity.agentId) throw new AppError(403, "AGENT_TOKEN_REQUIRED", "Use an agent-bound runtime token");
      const agentId = uuid(identity.agentId, "agentId");
      const args = params.arguments ?? {};
      let result: unknown;
      switch (params.name) {
        case "avraxe_capabilities":
          result = { capabilities: await request("/api/operations/capabilities", signal) };
          break;
        case "avraxe_take_the_wheel":
          result = await request(`/api/agents/${agentId}/operations`, signal, {
            mode: "take_the_wheel",
            objective: text(args.objective, "objective"),
            capability: text(args.capability, "capability", 100),
            parameters: operationParameters(args),
            idempotencyKey: text(args.idempotencyKey, "idempotencyKey", 200),
            threadKey: args.threadKey,
            runAt: args.runAt,
            dependsOn: args.dependsOn,
          });
          break;
        case "avraxe_memory_recall":
          result = await request(`/api/agents/${agentId}/recall`, signal, {
            query: text(args.query, "query", 4000), validAt: args.validAt, knownAt: args.knownAt,
          });
          break;
        case "avraxe_unfinished_operations":
          result = { operations: await request(`/api/agents/${agentId}/operations/unfinished`, signal) };
          break;
        case "avraxe_objective_inbox":
          result = { objectives: await request("/api/objectives", signal) };
          break;
        case "avraxe_objective_status":
          result = await request(`/api/objectives/${uuid(args.objectiveId, "objectiveId")}`, signal);
          break;
        case "avraxe_claim_objective":
          result = await request(`/api/objectives/${uuid(args.objectiveId, "objectiveId")}/claim`, signal, { client: env.AVRAXE_PLANNING_CLIENT ?? "mcp" });
          break;
        case "avraxe_report_objective_failure":
          result = await request(`/api/objectives/${uuid(args.objectiveId, "objectiveId")}/failure`, signal, {
            leaseToken: uuid(args.leaseToken, "leaseToken"), code: text(args.code, "code", 40),
          });
          break;
        case "avraxe_objective_progress":
          result = await request(`/api/objectives/${uuid(args.objectiveId, "objectiveId")}/progress`, signal, {
            leaseToken: uuid(args.leaseToken, "leaseToken"), note: text(args.note, "note", 1000),
          });
          break;
        case "avraxe_submit_objective_plan": {
          const json = text(args.stepsJson, "stepsJson", 32000);
          let steps: unknown;
          try { steps = JSON.parse(json); } catch { throw badRequest("stepsJson must be a JSON array"); }
          result = await request(`/api/objectives/${uuid(args.objectiveId, "objectiveId")}/plan`, signal, {
            leaseToken: uuid(args.leaseToken, "leaseToken"), rationale: text(args.rationale, "rationale", 2000), steps,
          });
          break;
        }
        case "avraxe_operation_status":
          result = await request(`/api/operations/${uuid(args.taskId, "taskId")}`, signal);
          break;
        default:
          throw new AppError(404, "UNKNOWN_TOOL", "Unknown Avraxe tool");
      }
      return { structuredContent: object(result), content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      const failure = classifyFailure(error instanceof AppError ? error : new AppError(503, "UNAVAILABLE", "The Avraxe tool request could not complete"));
      const payload = { code: failure.code, error: error instanceof AppError ? error.message : failure.message,
        classification: failure.classification, recoverable: failure.recoverable, nextAction: failure.nextAction };
      return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
