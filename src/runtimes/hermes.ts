import { AppError } from "../errors.ts";
import { sandboxClientFromEnv } from "../sandbox/client.ts";
import { object, uuid } from "../validate.ts";
import { RuntimeDeclined, RuntimeError, type Runtime } from "./runtime.ts";

const providers = new Map([
  ["openrouter", "OPENROUTER_API_KEY"],
  ["openai-api", "OPENAI_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
]);

// Broker audit records command arguments. Keep the prompt in the transient
// environment and assemble it without interpreting its contents as shell code.
const launch = [
  'prompt=""',
  'for ((index=0; index < $1; index++)); do key="AVRAXE_PROMPT_$index"; prompt+="${!key}"; unset "$key"; done',
  'exec hermes chat --safe-mode --quiet --toolsets avraxe-model-only --max-turns 1 --provider "$2" --model="$3" --query="$prompt"',
].join("\n");

export function hermesRuntimeFromEnv(env: NodeJS.ProcessEnv): Runtime | null {
  if (!env.AVRAXE_HERMES_AGENT_GRANTS?.trim()) return null;
  const configured: unknown = JSON.parse(env.AVRAXE_HERMES_AGENT_GRANTS);
  if (!Array.isArray(configured) || !configured.length) throw new Error("Set a nonempty Hermes grant list");
  const grants = new Map<string, { provider: string; secret: string }>();
  for (const entry of configured) {
    const grant = object(entry);
    const tenantId = uuid(grant.tenantId, "Hermes tenant ID");
    const agentId = uuid(grant.agentId, "Hermes agent ID");
    const provider = String(grant.provider);
    const secret = providers.get(provider);
    const id = tenantId + "/" + agentId;
    if (!secret || grants.has(id)) throw new Error("Invalid or duplicate Hermes provider grant");
    grants.set(id, { provider, secret });
  }
  const broker = sandboxClientFromEnv(env);
  if (!broker) throw new Error("Hermes grants require a sandbox broker");
  return {
    id: "hermes",
    atMostOnce: false,
    defaultModel: env.AVRAXE_HERMES_MODEL?.trim() || null,
    async execute({ identity, model, messages }, signal) {
      const grant = identity && grants.get(identity.tenantId + "/" + identity.agentId);
      if (!identity || !grant) throw new AppError(403, "HERMES_NOT_GRANTED", "The agent has no Hermes runtime grant");
      const { tenantId, agentId } = identity;
      const prompt = JSON.stringify(messages);
      if (Buffer.byteLength(prompt) > 60_000) throw new AppError(400, "HERMES_CONTEXT_LIMIT", "The Hermes prompt exceeded its context budget");
      const chunks = prompt.match(/[\s\S]{1,4000}/gu) ?? [];
      const workspace = "hermes-" + agentId.replaceAll("-", "");
      signal.throwIfAborted();
      const session = await broker.openSession({ tenantId, agentId, workspace, profile: "agents", network: "egress",
        ttlSeconds: 120, reuse: false });
      if (session.tenantId !== tenantId || session.agentId !== agentId || session.workspace !== workspace ||
          session.profile !== "agents" || session.network !== "egress" || !/^[\da-f-]{36}$/i.test(session.sessionId)) {
        throw new AppError(403, "HERMES_SESSION_SCOPE_MISMATCH", "The Hermes sandbox scope did not match the grant");
      }
      try {
        signal.throwIfAborted();
        const result = await broker.exec(tenantId, session.sessionId, {
          argv: ["bash", "-c", launch, "avraxe-hermes", String(chunks.length), grant.provider, model],
          env: { HOME: "/tmp", HERMES_HOME: "/tmp/hermes", ...Object.fromEntries(chunks.map((chunk, i) => ["AVRAXE_PROMPT_" + i, chunk])) },
          secrets: [grant.secret],
          timeoutMs: 25_000,
          maxOutputBytes: 48_000,
        }, signal);
        if (result.sessionId !== session.sessionId) throw new AppError(403, "HERMES_SESSION_SCOPE_MISMATCH", "The Hermes execution scope changed");
        const answer = result.stdout.trim();
        if (result.exitCode === 0 && !result.timedOut && !result.terminated && !result.stdoutTruncated && answer) {
          return { text: answer, actualModel: null };
        }
        if (/\b(401|403|authentication failed|invalid api key|no api key)\b/i.test(result.stderr)) {
          throw new RuntimeError("Hermes provider rejected the credential", false, 401);
        }
        if (/\b(content policy|content filter|safety policy)\b/i.test(result.stderr)) throw new RuntimeDeclined();
        throw new RuntimeError("Hermes produced no usable response", result.timedOut || result.terminated || result.exitCode === 75);
      } finally {
        // A broker-side TTL also covers worker or connection loss during cleanup.
        await broker.closeSession(tenantId, session.sessionId).catch(() => {});
      }
    },
  };
}
