import { RuntimeDeclined, RuntimeError, type Runtime } from "./runtime.ts";

/**
 * Chat Completions-compatible endpoint. A plain completion has no side effects
 * beyond its cost, so it is safe to retry after an interruption.
 */
export function openAiCompatibleRuntime(options: {
  url: string;
  apiKey: string;
  defaultModel: string | null;
  timeoutMs?: number;
}): Runtime {
  return {
    id: "openai-compatible",
    atMostOnce: false,
    defaultModel: options.defaultModel,
    async execute(request, signal) {
      let response: Response;
      try {
        response = await fetch(options.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.apiKey}` },
          body: JSON.stringify({ model: request.model, messages: request.messages }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 120_000)]),
        });
      } catch (error) {
        throw new RuntimeError(`Model request failed: ${error instanceof Error ? error.message : "network error"}`, true);
      }
      if (!response.ok) {
        if ([400, 403, 422].includes(response.status)) {
          const body = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
          if (body?.error?.code === "content_filter" || body?.error?.code === "content_policy_violation") {
            throw new RuntimeDeclined();
          }
          // The native bridge's own explanation (no provider text), so the owner hears why and what to use instead.
          if (body?.error?.code === "TOOL_SIMULATION" && typeof body.error.message === "string") {
            throw new RuntimeError(body.error.message.slice(0, 400), false, response.status);
          }
        }
        // 408/429/5xx are transient; anything else (bad model, auth) will not fix itself.
        const retryable = response.status === 408 || response.status === 429 || (response.status >= 500 && response.status !== 501);
        throw new RuntimeError(`Model request failed: HTTP ${response.status}`, retryable, response.status);
      }
      const json = (await response.json().catch(() => null)) as {
        model?: unknown;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
        choices?: { finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }[];
      } | null;
      const choice = json?.choices?.[0];
      if (choice?.finish_reason === "content_filter" || (typeof choice?.message?.refusal === "string" && choice.message.refusal.trim())) {
        throw new RuntimeDeclined();
      }
      const text = choice?.message?.content;
      if (typeof text !== "string") throw new RuntimeError("Invalid provider response", false);
      const count = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);
      const input = count(json?.usage?.prompt_tokens), output = count(json?.usage?.completion_tokens);
      return { text, actualModel: typeof json?.model === "string" ? json.model : null,
        ...(input !== null && output !== null ? { usage: { inputTokens: input, outputTokens: output, estimatedCostUsd: null, actualCostUsd: null } } : {}) };
    },
  };
}
