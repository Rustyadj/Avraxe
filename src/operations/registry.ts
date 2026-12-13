import type { Db, Queryable } from "../db/pool.ts";
import { AppError } from "../errors.ts";
import { RuntimeDeclined, RuntimeError } from "../runtimes/runtime.ts";
import { SandboxError } from "../sandbox/client.ts";
import { recoveryAdvice, type FailureClass } from "../recovery/policy.ts";
import type { Principal } from "../identity/principals.ts";

export type FailureCause = "missing_knowledge" | "technical" | "tool_unavailable" | "insufficient_context"
  | "unsupported_operation" | "model_limitation" | "security" | "authorization" | "verification_failed";

export interface Failure {
  cause: FailureCause;
  code: string;
  message: string;
  retryable?: boolean;
  classification?: FailureClass;
}
export class OperationFailure extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.message);
    this.failure = failure;
  }
}

export function classifyFailure(error: unknown) {
  return describeFailure(rawFailure(error));
}

export function describeFailure(failure: Failure) {
  const classification = failure.code === "PROVIDER_REFUSAL" ? "binding_provider_restriction"
    : failure.cause === "security" ? "security_restriction"
    : failure.cause === "authorization" ? (failure.classification === "missing_credentials"
      ? "missing_credentials" : "authorization_restriction")
    : failure.classification ?? (
      failure.retryable ? "temporary_service_failure"
      : failure.cause === "insufficient_context" || failure.cause === "missing_knowledge" ? "insufficient_context"
      : failure.cause === "tool_unavailable" ? "missing_tools"
      : failure.cause === "model_limitation" || failure.cause === "unsupported_operation" ? "incorrect_capability_assumption"
      : failure.cause === "verification_failed" ? "verification_failure" : "technical_limitation"
  );
  const advice = recoveryAdvice(classification);
  return { ...failure, ...advice, retryable: advice.recoverable && failure.retryable === true };
}

function rawFailure(error: unknown): Failure {
  if (error instanceof OperationFailure) return error.failure;
  if (error instanceof SandboxError && error.code === "SECRETS_UNAVAILABLE") return {
    cause: "authorization", classification: "missing_credentials", code: error.code,
    message: "The broker has no installed credential for the selected runtime",
  };
  if (error instanceof SandboxError) return { cause: error.failureCause,
    code: /^[A-Z0-9_]{3,40}$/.test(error.code) ? error.code : "BROKER_FAILURE",
    message: "The sandbox broker could not complete the operation",
    retryable: [0, 408, 429, 502, 503, 504].includes(error.status) };
  if (error instanceof RuntimeDeclined) return { cause: "security", code: "PROVIDER_REFUSAL", message: error.message };
  if (error instanceof RuntimeError) {
    if (error.status === 401) return { cause: "authorization", classification: "missing_credentials",
      code: "PROVIDER_CREDENTIALS_REQUIRED", message: "The provider rejected the configured credentials" };
    if (error.status === 403) {
      return { cause: "authorization", code: "PROVIDER_DENIED", message: "The provider rejected access" };
    }
    if (error.status === 404) return { cause: "model_limitation", code: "PROVIDER_MODEL_OR_ENDPOINT_MISSING", message: "The requested provider resource is unavailable" };
    if (error.status === 501) return { cause: "unsupported_operation", code: "PROVIDER_UNSUPPORTED", message: "The provider does not support this operation" };
    return { cause: error.retryable ? "tool_unavailable" : "technical", code: "PROVIDER_FAILURE",
      message: "The provider could not complete the request", retryable: error.retryable };
  }
  if (error instanceof AppError) {
    if (error.code === "MODEL_UNAVAILABLE") return { cause: "model_limitation", code: error.code, message: error.message };
    if (error.code === "CAPABILITY_MISSING" || error.code === "UNKNOWN_TOOL") {
      return { cause: "tool_unavailable", code: error.code, message: error.message };
    }
    switch (error.status) {
      case 401:
      case 403: return { cause: "authorization", code: error.code, message: "The operation lacks authority" };
      case 400:
      case 422: return { cause: "insufficient_context", code: error.code, message: error.message };
      case 405:
      case 415:
      case 501: return { cause: "unsupported_operation", code: error.code, message: "The endpoint does not support the requested operation" };
      case 408:
      case 429:
      case 502:
      case 503:
      case 504: return { cause: "tool_unavailable", code: error.code, message: "The endpoint is temporarily unavailable", retryable: true };
      case 404: return { cause: "missing_knowledge", code: error.code, message: error.message };
    }
  }
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[A-Z0-9_]{3,40}$/.test(error.code) ? error.code : "UNEXPECTED";
  return { cause: "technical", code, message: "The capability could not complete the operation" };
}

export interface OperationRequest {
  capability: string;
  parameters: Record<string, unknown>;
  mode: "take_the_wheel";
}
export interface OperationContext {
  db: Db;
  principal: Principal;
  agentId: string;
  operationId: string;
  authorizeWrite: (q: Queryable) => Promise<void>;
  signal: AbortSignal;
}
export interface Research {
  available: boolean;
  reason: string;
}
export interface Approach {
  id: string;
  description: string;
  research: (parameters: Record<string, unknown>, context: OperationContext) => Promise<Research>;
  execute: (parameters: Record<string, unknown>, context: OperationContext) => Promise<Record<string, unknown>>;
}
export type Verification = { passed: true; facts: Record<string, unknown> } | { passed: false; failure: Failure };

export interface Capability {
  id: string;
  description: string;
  eligible?: (parameters: Record<string, unknown>, principal: Principal) => boolean;
  visible?: (principal: Principal) => boolean;
  validate: (parameters: Record<string, unknown>) => Record<string, unknown>;
  approaches: readonly Approach[];
  verifier: {
    id: string;
    check: (parameters: Record<string, unknown>, candidate: Record<string, unknown>, context: OperationContext)
      => Promise<Verification>;
  };
}

/** Only trusted server code installs capabilities. Runtime callers select a published contract. */
export class CapabilityRegistry {
  readonly #entries = new Map<string, Capability>();

  register(capability: Capability): this {
    const keys = capability.approaches.map(({ id }) => id);
    if (this.#entries.has(capability.id) || new Set(keys).size !== keys.length || keys.includes(capability.verifier.id)) {
      throw new Error(`Conflicting capability identifiers for ${capability.id}`);
    }
    this.#entries.set(capability.id, capability);
    return this;
  }

  get(id: string): Capability | undefined {
    return this.#entries.get(id);
  }

  list(principal?: Principal) {
    return [...this.#entries.values()].filter((entry) => !principal || !entry.visible || entry.visible(principal)).map(({ id, description, approaches, verifier }) => ({
      id, description, approaches: approaches.map((approach) => ({ id: approach.id, description: approach.description })),
      verifier: verifier.id,
    }));
  }
}
