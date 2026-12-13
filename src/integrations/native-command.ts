import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RESOURCEFULNESS_DIRECTIVE } from "../recovery/policy.ts";
import { AppError } from "../errors.ts";
import { objectivePlannerDirectives } from "../intelligence/planner-directives.ts";
import { object, uuid } from "../validate.ts";
import { invokeNative } from "./native-client.ts";

const tools = ["avraxe_objective_status", "avraxe_objective_progress", "avraxe_submit_objective_plan",
  "avraxe_memory_recall", "avraxe_capabilities", "avraxe_report_objective_failure", "avraxe_awareness", "avraxe_memory_provenance"];
const writes = ["avraxe_objective_progress", "avraxe_submit_objective_plan", "avraxe_report_objective_failure"];

export async function launchPendingObjective(provider: string, env: NodeJS.ProcessEnv = process.env) {
  if (provider !== "codex" && provider !== "claude") throw new AppError(400, "NATIVE_PROVIDER_INVALID", "Select codex or claude");
  const origin = new URL(env.AVRAXE_API_URL ?? "http://127.0.0.1:3000");
  const local = origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  let token = env.AVRAXE_AGENT_TOKEN;
  if (env.AVRAXE_AGENT_TOKEN_FILE) {
    try {
      const credential = (await readFile(env.AVRAXE_AGENT_TOKEN_FILE, "utf8")).trim();
      token = credential.startsWith("{") ? object(JSON.parse(credential)).token as string : credential;
    } catch {
      throw new AppError(400, "NATIVE_CREDENTIAL_UNAVAILABLE", "Could not read the native launcher's credential file");
    }
  }
  if ((!local && origin.protocol !== "https:") || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash || typeof token !== "string" || !/^avx_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new AppError(400, "NATIVE_CONFIG_INVALID", "Set an agent-bound token and an HTTPS or loopback API origin");
  }
  async function call(path: string, body?: Record<string, unknown>) {
    return fetch(new URL(path, origin), { method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined });
  }
  const me = await call("/api/me");
  if (!me.ok) throw new AppError(me.status, "NATIVE_IDENTITY_UNAVAILABLE", "Could not authenticate the native launcher");
  const identity = object(await me.json());
  if (!identity.agentId) throw new AppError(403, "AGENT_TOKEN_REQUIRED", "The launcher requires an agent-bound credential");
  const profileResponse = await call("/api/agents/" + uuid(identity.agentId, "agentId"));
  if (!profileResponse.ok) throw new AppError(profileResponse.status, "NATIVE_PROFILE_UNAVAILABLE", "Could not resolve the agent profile");
  const profile = object(await profileResponse.json());
  if ((profile.runtime === "codex" || profile.runtime === "claude") && profile.runtime !== provider) {
    throw new AppError(403, "NATIVE_PROVIDER_NOT_ASSIGNED", "The selected native runtime is outside the agent assignment");
  }
  const model = profile.runtime === provider && typeof profile.model === "string" ? profile.model : null;
  if (profile.runtime === provider && !model) throw new AppError(409, "NATIVE_MODEL_REQUIRED", "Configure the assigned native runtime model before launching");
  const inbox = await call("/api/objectives");
  if (!inbox.ok) throw new AppError(inbox.status, "NATIVE_INBOX_UNAVAILABLE", "Could not read the objective inbox");
  const entries: unknown = await inbox.json();
  if (!Array.isArray(entries)) throw new Error("Unexpected objective inbox response");
  for (const entry of entries) {
    const candidate = object(entry);
    if (candidate.planner_mode !== "external" || (candidate.planning_client && candidate.planning_client !== provider)) continue;
    const stage = candidate.stage;
    if (stage !== "RECEIVED" && stage !== "REPLANNING" &&
      (stage !== "PLANNING" || Date.parse(String(candidate.lease_until)) > Date.now())) continue;
    const id = uuid(candidate.id, "objective ID");
    const claimed = await call(`/api/objectives/${id}/claim`, { client: provider });
    if (claimed.status === 409 || claimed.status === 403) continue;
    if (!claimed.ok) throw new AppError(claimed.status, "NATIVE_CLAIM_UNAVAILABLE", "Could not claim the objective");
    const lease = uuid(object(await claimed.json()).leaseToken, "lease token");
    const prompt = `${RESOURCEFULNESS_DIRECTIVE}
Agent profile: ${String(profile.name)}. Role: ${String(profile.role)}. Personality: ${String(profile.personality)}.
Plan the assigned Avraxe objective ${id} using only the allowlisted Avraxe MCP tools.
The existing planning lease token is ${lease}. Use the objective status to read the actual goal and prior results.
Recall authorized historical knowledge when relevant.
Record progress and submit a dependency-ordered stepsJson plan with the lease token.
${objectivePlannerDirectives}`;
    const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
    const telemetry = await invokeNative(provider, token, tools, prompt, writes, origin.origin, cli, model);
    // The launcher never treats process exit status as completion.
    const followup = await call(`/api/objectives/${id}`);
    if (!followup.ok) throw new AppError(followup.status, "NATIVE_STATUS_UNAVAILABLE", "Could not verify the objective state");
    const state = object(object(await followup.json()).objective);
    if (state.stage === "PLANNING") {
      const reported = await call(`/api/objectives/${id}/failure`, { leaseToken: lease, code: telemetry.blocker ?? "CLIENT_NO_PLAN" });
      if (reported.ok) return { objectiveId: id, stage: object(await reported.json()).stage, revision: state.revision, ...telemetry };
      if (reported.status !== 409) throw new AppError(reported.status, "NATIVE_RECOVERY_UNAVAILABLE", "Could not record the planning outcome");
      const current = await call(`/api/objectives/${id}`);
      if (!current.ok) throw new AppError(current.status, "NATIVE_STATUS_UNAVAILABLE", "Could not verify the objective state");
      Object.assign(state, object(object(await current.json()).objective));
    }
    return { objectiveId: id, stage: state.stage, revision: state.revision, ...telemetry };
  }
  return null;
}

export async function serveNativeAgent(provider: string, once: boolean) {
  let stopping = false;
  let consecutiveFailures = 0;
  const signal = () => { stopping = true; };
  process.once("SIGTERM", signal);
  process.once("SIGINT", signal);
  try {
    do {
      try {
        const result = await launchPendingObjective(provider);
        consecutiveFailures = 0;
        if (result) process.stdout.write(JSON.stringify(result) + "\n");
      } catch (error) {
        consecutiveFailures++;
        if (once || consecutiveFailures >= 6 || error instanceof AppError && [400, 401, 403].includes(error.status)) throw error;
        process.stderr.write(JSON.stringify({ event: "native_launcher_error", message: error instanceof Error ? error.message : "Unknown error" }) + "\n");
      }
      if (!once && !stopping) await delay(Math.min(60000, 3000 * 2 ** consecutiveFailures));
    } while (!once && !stopping);
  } finally {
    process.off("SIGTERM", signal);
    process.off("SIGINT", signal);
  }
}
