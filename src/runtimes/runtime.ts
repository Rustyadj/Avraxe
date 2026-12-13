import { AppError } from "../errors.ts";

export interface RuntimeMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type RuntimeIdentity = { tenantId: string; agentId: string };

export interface RuntimeRequest {
  model: string;
  identity?: { tenantId: string; agentId: string };
  messages: RuntimeMessage[];
}

export interface RuntimeUsage {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
  actualCostUsd: number | null;
}

export interface RuntimeResult {
  text: string;
  /** The model the provider reports having used; null when it does not report one. */
  actualModel: string | null;
  /** Provider-reported usage; absent when the provider does not report it. */
  usage?: RuntimeUsage;
}

/**
 * An execution backend. Reasoning, memory and identity live in Avraxe; a
 * runtime only turns a request into text. Swapping it never changes who the
 * agent is.
 */
export interface Runtime {
  readonly id: string;
  /**
   * True when dispatching the same request twice could repeat a side effect
   * (tool use, messages sent, money spent beyond a model call). A task on such
   * a runtime that was interrupted after dispatch is parked for review, never
   * re-run automatically.
   */
  readonly atMostOnce: boolean;
  readonly defaultModel: string | null;
  defaultModelFor?(identity: RuntimeIdentity): string | null;
  execute(request: RuntimeRequest, signal: AbortSignal): Promise<RuntimeResult>;
}

/** Retryable: the request may succeed if sent again later. */
export class RuntimeError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  constructor(message: string, retryable: boolean, status?: number) {
    super(message);
    this.name = "RuntimeError";
    this.retryable = retryable;
    if (status !== undefined) this.status = status;
  }
}

/** Explicit provider refusal. The framework never retries through another tool or model. */
export class RuntimeDeclined extends RuntimeError {
  constructor() {
    super("The provider declined this request", false);
    this.name = "RuntimeDeclined";
  }
}

/** Raised, never silently substituted, when the requested model cannot be used. */
export function modelUnavailable(runtime: string, requestedModel: string | null, reason: string) {
  return new AppError(503, "MODEL_UNAVAILABLE", `Model unavailable on ${runtime}: ${reason}`, {
    runtime,
    requestedModel,
    reason,
  });
}

export class RuntimeRegistry {
  readonly #runtimes = new Map<string, Runtime>();
  register(runtime: Runtime): this {
    this.#runtimes.set(runtime.id, runtime);
    return this;
  }
  get(id: string): Runtime | undefined {
    return this.#runtimes.get(id);
  }
  /** Resolution order: agent's persisted model, then the runtime's deployment default. */
  resolve(runtimeId: string, agentModel: string | null, identity?: RuntimeIdentity): { runtime: Runtime; model: string } {
    const runtime = this.#runtimes.get(runtimeId);
    if (!runtime) throw modelUnavailable(runtimeId, agentModel, "runtime is not configured");
    const model = agentModel ?? (identity && runtime.defaultModelFor ? runtime.defaultModelFor(identity) : runtime.defaultModel);
    if (!model) throw modelUnavailable(runtimeId, null, "no model set on the agent and no deployment default");
    return { runtime, model };
  }
}
