import { AppError } from "../errors.ts";
import { sandboxClientFromEnv } from "../sandbox/client.ts";
import { object, uuid } from "../validate.ts";
import { RuntimeDeclined, RuntimeError, type Runtime } from "./runtime.ts";

const providers = new Map([
  ["openrouter", "OPENROUTER_API_KEY"],
  ["openai-api", "OPENAI_API_KEY"],
  ["anthropic", "ANTHROPIC_API_KEY"],
  ["nous", "NOUS_API_KEY"],
  ["openai-codex", "HERMES_CODEX_AUTH_JSON"],
]);

// Broker audit records command arguments. Keep the prompt in the transient
// environment and assemble it without interpreting its contents as shell code.
const launch = [
  'umask 077',
  'if [[ "$2" == openai-codex ]]; then',
  `  /opt/hermes/bin/python -c 'import json, os; from hermes_cli.auth import _save_codex_tokens; _save_codex_tokens(json.loads(os.environ["HERMES_CODEX_AUTH_JSON"])["tokens"])' </dev/null || exit 78`,
  '  unset HERMES_CODEX_AUTH_JSON',
  'fi',
  'prompt=""',
  'for ((index=0; index < $1; index++)); do key="AVRAXE_PROMPT_$index"; prompt+="${!key}"; unset "$key"; done',
  `exec /opt/hermes/bin/python -c '
import json, os, sqlite3, sys
from pathlib import Path
from toolsets import TOOLSETS
TOOLSETS["avraxe-model-only"] = {"description": "Avraxe pure planner", "tools": [], "includes": []}
from model_tools import get_tool_definitions
if get_tool_definitions(enabled_toolsets=["avraxe-model-only"], quiet_mode=True):
    sys.exit(77)
from hermes_cli.main import main
try:
    main()
finally:
    path = Path(os.environ["HERMES_HOME"]) / "state.db"
    try:
        with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
            row = db.execute("SELECT input_tokens, output_tokens, estimated_cost_usd, actual_cost_usd FROM sessions ORDER BY started_at DESC LIMIT 1").fetchone()
        if row:
            print("AVRAXE_HERMES_USAGE=" + json.dumps(dict(zip(("inputTokens", "outputTokens", "estimatedCostUsd", "actualCostUsd"), row))), file=sys.stderr)
    except (OSError, sqlite3.Error):
        pass
' chat --safe-mode --quiet --toolsets avraxe-model-only --max-turns 1 --provider "$2" --model="$3" --query="$prompt"`,
].join("\n");

export function hermesRuntimeFromEnv(env: NodeJS.ProcessEnv): Runtime | null {
  if (!env.AVRAXE_HERMES_AGENT_GRANTS?.trim()) return null;
  const configured: unknown = JSON.parse(env.AVRAXE_HERMES_AGENT_GRANTS);
  if (!Array.isArray(configured) || !configured.length) throw new Error("Set a nonempty Hermes grant list");
  const grants = new Map<string, { provider: string; secret: string; model: string | null }>();
  for (const entry of configured) {
    const grant = object(entry);
    const tenantId = uuid(grant.tenantId, "Hermes tenant ID");
    const agentId = uuid(grant.agentId, "Hermes agent ID");
    const provider = String(grant.provider);
    const secret = providers.get(provider);
    const id = tenantId + "/" + agentId;
    if (!secret || grants.has(id)) throw new Error("Invalid or duplicate Hermes provider grant");
    const model = grant.model === undefined ? null : String(grant.model).trim();
    if (model !== null && (!model || model.length > 200)) throw new Error("Invalid Hermes grant model");
    grants.set(id, { provider, secret, model });
  }
  const broker = sandboxClientFromEnv(env);
  if (!broker) throw new Error("Hermes grants require a sandbox broker");
  return {
    id: "hermes",
    atMostOnce: false,
    defaultModel: env.AVRAXE_HERMES_MODEL?.trim() || null,
    defaultModelFor(identity) {
      return grants.get(identity.tenantId + "/" + identity.agentId)?.model ?? this.defaultModel;
    },
    async execute({ identity, model, messages }, signal) {
      const grant = identity && grants.get(identity.tenantId + "/" + identity.agentId);
      if (!identity || !grant) throw new AppError(403, "HERMES_NOT_GRANTED", "The agent has no Hermes runtime grant");
      // A configured grant pins the provider and optionally its model.
      if (grant.model && grant.model !== model) {
        throw new AppError(403, "HERMES_MODEL_NOT_GRANTED", "The requested model does not match the Hermes grant");
      }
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
        let stdout = "";
        let stderr = "";
        const result = await broker.execStream(tenantId, session.sessionId, {
          argv: ["bash", "-c", launch, "avraxe-hermes", String(chunks.length), grant.provider, model],
          env: { HOME: "/tmp", HERMES_HOME: "/tmp/hermes", ...Object.fromEntries(chunks.map((chunk, i) => ["AVRAXE_PROMPT_" + i, chunk])) },
          agentSecret: grant.secret,
          timeoutMs: 50_000,
          maxOutputBytes: 48_000,
        }, (event) => {
          if (event.type !== "output") return;
          if (event.stream === "stdout") stdout += event.data;
          else stderr += event.data;
        }, signal);
        if (result.sessionId !== session.sessionId) throw new AppError(403, "HERMES_SESSION_SCOPE_MISMATCH", "The Hermes execution scope changed");
        const clean = stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
        const lines = clean.trim().split(/\r?\n/);
        // Hermes 0.19.0 emits its local scanner startup notice on stdout even in quiet mode.
        while (lines[0]?.trim() === "⚠ tirith security scanner enabled but not available — command scanning will use pattern matching only") lines.shift();
        const answer = lines.join("\n").trim();
        if (result.exitCode === 77 || stdout.startsWith("Warning: Unknown toolsets:")) {
          throw new AppError(403, "HERMES_TOOL_SCOPE_INVALID", "Hermes could not verify a model-only tool scope");
        }
        if (result.exitCode === 0 && !result.timedOut && !result.terminated && !result.stdoutTruncated && answer) {
          const metadata = stderr.split(/\r?\n/).findLast((line) => line.startsWith("AVRAXE_HERMES_USAGE="));
          let raw;
          try { raw = metadata && JSON.parse(metadata.slice("AVRAXE_HERMES_USAGE=".length)); }
          catch { /* Missing telemetry does not invalidate an otherwise valid answer. */ }
          const cost = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
          const usage = raw && Number.isSafeInteger(raw.inputTokens) && raw.inputTokens >= 0 &&
            Number.isSafeInteger(raw.outputTokens) && raw.outputTokens >= 0
            ? { inputTokens: raw.inputTokens, outputTokens: raw.outputTokens,
              estimatedCostUsd: cost(raw.estimatedCostUsd), actualCostUsd: cost(raw.actualCostUsd) } : null;
          return { text: answer, actualModel: null, ...(usage ? { usage } : {}) };
        }
        if (result.exitCode === 78) throw new RuntimeError("Hermes could not load the supplied OAuth credential", false, 401);
        if (/\b(content policy violation|content filter(?:ed)?|safety policy violation)\b/i.test(stderr)) throw new RuntimeDeclined();
        if (/\bHTTP (403|Forbidden)\b/i.test(stderr)) throw new RuntimeError("Hermes provider denied access", false, 403);
        if (/\b(?:HTTP 401|401 invalid API key|authentication failed|invalid api key|no api key)\b/i.test(stderr)) {
          throw new RuntimeError("Hermes provider rejected the credential", false, 401);
        }
        if (/\b(?:HTTP 429|rate limit(?:ed)?)\b/i.test(stderr)) throw new RuntimeError("Hermes provider rate limited the request", true, 429);
        throw new RuntimeError("Hermes produced no usable response", result.timedOut || result.terminated || result.exitCode === 75);
      } finally {
        // A broker-side TTL also covers worker or connection loss during cleanup.
        await broker.closeSession(tenantId, session.sessionId).catch(() => {});
      }
    },
  };
}
