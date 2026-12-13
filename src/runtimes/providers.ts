import { readFileSync } from "node:fs";
import { RuntimeDeclined, RuntimeError, type Runtime, type RuntimeRequest, type RuntimeResult } from "./runtime.ts";

/**
 * Named model providers (AVRAXE_MODEL_PROVIDERS_FILE). Each provider is an OpenAI-compatible
 * Chat Completions endpoint (OpenAI, DeepSeek, Qwen/DashScope compatible mode, GLM/Zhipu,
 * vLLM, Ollama, llama.cpp, LM Studio...) or the Anthropic Messages API. Nothing about model
 * availability or price is built in: models are listed from each provider's /models endpoint,
 * and prices are whatever the owner configured. An agent selects "<provider>/<model>".
 */

export type ProviderKind = "openai" | "anthropic";
export type Price = { inputPerMTok: number; outputPerMTok: number };
export type ProviderConfig = {
  id: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string | null;
  /** Anthropic API version header. */
  apiVersion?: string;
  timeoutMs: number;
  maxTokens: number;
  /** USD per million tokens, per model id, as configured by the owner. */
  pricing: Record<string, Price>;
};

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const LOOPBACK_OR_PRIVATE = /^http:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]|host\.docker\.internal|[a-z0-9-]+)(:\d+)?(\/|$)/;

function number(value: unknown, where: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new Error(`${where} must be a number in [${min}, ${max}]`);
  return value;
}

/** Parse and validate the providers file. Keys come from files (keyFile) or the environment (keyEnv), never the file itself. */
export function parseProviders(raw: unknown, env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = (p) => readFileSync(p, "utf8")): ProviderConfig[] {
  const list = (raw as { providers?: unknown })?.providers;
  if (!Array.isArray(list) || list.length === 0 || list.length > 32) throw new Error("model providers file needs 1-32 providers");
  const seen = new Set<string>();
  return list.map((p: Record<string, unknown>, i) => {
    const where = `providers[${i}]`;
    const id = p.id;
    if (typeof id !== "string" || !ID.test(id) || seen.has(id)) throw new Error(`${where}.id must be a unique lowercase identifier`);
    seen.add(id);
    const kind = (p.kind ?? "openai") as ProviderKind;
    if (kind !== "openai" && kind !== "anthropic") throw new Error(`${where}.kind must be openai or anthropic`);
    const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.replace(/\/+$/, "") : "";
    // Remote endpoints must be HTTPS; plain HTTP only for local inference servers (loopback or a Compose service name).
    if (!/^https:\/\/[^\s/]+/.test(baseUrl) && !LOOPBACK_OR_PRIVATE.test(baseUrl)) throw new Error(`${where}.baseUrl must be https:// or a local http:// endpoint`);
    if (p.apiKey !== undefined) throw new Error(`${where}: put the key in keyFile or keyEnv, not in the providers file`);
    let apiKey: string | null = null;
    if (typeof p.keyFile === "string") apiKey = read(p.keyFile).trim();
    else if (typeof p.keyEnv === "string") apiKey = env[p.keyEnv]?.trim() || null;
    if ((p.keyFile !== undefined || p.keyEnv !== undefined) && !apiKey) throw new Error(`${where}: the configured key is empty`);
    const pricing: Record<string, Price> = {};
    for (const [model, price] of Object.entries((p.pricing ?? {}) as Record<string, Record<string, unknown>>)) {
      pricing[model] = {
        inputPerMTok: number(price?.inputPerMTok, `${where}.pricing.${model}.inputPerMTok`, 0, 10_000),
        outputPerMTok: number(price?.outputPerMTok, `${where}.pricing.${model}.outputPerMTok`, 0, 10_000),
      };
    }
    return {
      id, kind, baseUrl, apiKey,
      apiVersion: typeof p.apiVersion === "string" ? p.apiVersion : undefined,
      timeoutMs: p.timeoutMs === undefined ? 120_000 : number(p.timeoutMs, `${where}.timeoutMs`, 1_000, 600_000),
      maxTokens: p.maxTokens === undefined ? 4096 : number(p.maxTokens, `${where}.maxTokens`, 1, 200_000),
      pricing,
    };
  });
}

export function providersFromEnv(env: NodeJS.ProcessEnv = process.env): ProviderConfig[] | null {
  const path = env.AVRAXE_MODEL_PROVIDERS_FILE?.trim();
  if (!path) return null;
  return parseProviders(JSON.parse(readFileSync(path, "utf8")), env);
}

/** "deepseek/deepseek-chat" → provider deepseek, model deepseek-chat. Model ids may themselves contain slashes. */
export function splitModel(model: string, providers: ReadonlyMap<string, ProviderConfig>): { provider: ProviderConfig; model: string } | null {
  const slash = model.indexOf("/");
  if (slash <= 0) return null;
  const provider = providers.get(model.slice(0, slash));
  const rest = model.slice(slash + 1);
  return provider && rest ? { provider, model: rest } : null;
}

export function priceOf(provider: ProviderConfig, model: string, input: number, output: number): number | null {
  const p = provider.pricing[model];
  return p ? Math.round((input * p.inputPerMTok + output * p.outputPerMTok)) / 1e6 : null;
}

function headers(p: ProviderConfig): Record<string, string> {
  if (p.kind === "anthropic") {
    return { "content-type": "application/json", "anthropic-version": p.apiVersion ?? "2023-06-01", ...(p.apiKey ? { "x-api-key": p.apiKey } : {}) };
  }
  return { "Content-Type": "application/json", ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}) };
}

function failure(status: number, provider: string): RuntimeError {
  // 408/429/5xx are transient; auth, unknown model and bad requests will not fix themselves on this provider.
  const retryable = status === 408 || status === 429 || (status >= 500 && status !== 501);
  return new RuntimeError(`Model request to ${provider} failed: HTTP ${status}`, retryable, status);
}

async function call(p: ProviderConfig, model: string, request: RuntimeRequest, signal: AbortSignal): Promise<RuntimeResult> {
  const anthropic = p.kind === "anthropic";
  const system = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const body = anthropic
    ? { model, max_tokens: p.maxTokens, ...(system ? { system } : {}), messages: request.messages.filter((m) => m.role !== "system") }
    : { model, messages: request.messages };
  let response: Response;
  try {
    response = await fetch(`${p.baseUrl}${anthropic ? "/v1/messages" : "/chat/completions"}`, {
      method: "POST", headers: headers(p), body: JSON.stringify(body), redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs)]),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new RuntimeError(`Model request to ${p.id} failed: ${error instanceof Error ? error.message : "network error"}`, true);
  }
  if (!response.ok) {
    if (!anthropic && [400, 403, 422].includes(response.status)) {
      const err = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
      if (err?.error?.code === "content_filter" || err?.error?.code === "content_policy_violation") throw new RuntimeDeclined();
    }
    throw failure(response.status, p.id);
  }
  const json = await response.json().catch(() => null) as Record<string, any> | null;
  const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);
  let text: unknown, input: number | null, output: number | null;
  if (anthropic) {
    if (json?.stop_reason === "refusal") throw new RuntimeDeclined();
    text = Array.isArray(json?.content) ? json!.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("") : undefined;
    input = count(json?.usage?.input_tokens); output = count(json?.usage?.output_tokens);
  } else {
    const choice = json?.choices?.[0];
    if (choice?.finish_reason === "content_filter" || (typeof choice?.message?.refusal === "string" && choice.message.refusal.trim())) throw new RuntimeDeclined();
    text = choice?.message?.content;
    input = count(json?.usage?.prompt_tokens); output = count(json?.usage?.completion_tokens);
  }
  if (typeof text !== "string") throw new RuntimeError(`Invalid response from ${p.id}`, false);
  const actual = typeof json?.model === "string" ? json.model : null;
  return {
    text,
    actualModel: actual ? `${p.id}/${actual}` : null,
    ...(input !== null && output !== null ? {
      usage: { inputTokens: input, outputTokens: output, estimatedCostUsd: priceOf(p, actual ?? model, input, output) ?? priceOf(p, model, input, output), actualCostUsd: null },
    } : {}),
  };
}

/**
 * The "openai-compatible" runtime over named providers. Models without a provider prefix go to
 * the legacy single endpoint (AVRAXE_MODEL_URL), when configured, so existing agents keep working.
 */
export function providerRuntime(providers: ProviderConfig[], legacy: Runtime | null, defaultModel: string | null): Runtime {
  const byId = new Map(providers.map((p) => [p.id, p]));
  return {
    id: "openai-compatible",
    atMostOnce: false,
    defaultModel: defaultModel ?? legacy?.defaultModel ?? null,
    async execute(request, signal) {
      const routed = splitModel(request.model, byId);
      if (routed) return call(routed.provider, routed.model, request, signal);
      if (legacy) return legacy.execute(request, signal);
      throw new RuntimeError(`No configured provider for model ${request.model}; use <provider>/<model>`, false, 404);
    },
  };
}

export type ProviderModels = { provider: string; kind: ProviderKind; models: string[] | null; error: string | null; priced: string[] };
const catalogCache = new Map<string, { at: number; value: ProviderModels }>();

/** The models a provider reports through its own listing endpoint. Cached for 10 minutes. */
export async function listProviderModels(p: ProviderConfig, fetcher: typeof fetch = fetch): Promise<ProviderModels> {
  const cached = catalogCache.get(p.id);
  if (cached && Date.now() - cached.at < 600_000) return cached.value;
  let value: ProviderModels;
  try {
    const response = await fetcher(`${p.baseUrl}${p.kind === "anthropic" ? "/v1/models?limit=1000" : "/models"}`, {
      headers: headers(p), redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json() as { data?: { id?: unknown }[]; models?: { name?: unknown; model?: unknown }[] };
    const ids = Array.isArray(json.data) ? json.data.map((m) => m.id)
      : Array.isArray(json.models) ? json.models.map((m) => m.model ?? m.name) : [];
    const models = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200))].sort();
    value = { provider: p.id, kind: p.kind, models, error: null, priced: Object.keys(p.pricing) };
  } catch (error) {
    value = { provider: p.id, kind: p.kind, models: null, error: error instanceof Error ? error.message : "listing failed", priced: Object.keys(p.pricing) };
  }
  catalogCache.set(p.id, { at: Date.now(), value });
  return value;
}

export function clearModelCatalogCache() { catalogCache.clear(); }
