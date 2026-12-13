import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { DEFAULT_CONTEXT_TOKEN_BUDGET } from "./lib/neural-engine/context-assembly.ts";

/** Reads NAME, or the file named by NAME_FILE (Docker/Compose secrets). */
function secret(env: NodeJS.ProcessEnv, name: string): string | null {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim() || null;
  return env[name]?.trim() || null;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return value;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export type EmbeddingConfig = { url: string; apiKey: string; model: string; queryPrefix: string; passagePrefix: string; revision: string };

export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  model: { url: string; apiKey: string; defaultModel: string | null } | null;
  embedding: EmbeddingConfig | null;
  nextEmbedding: EmbeddingConfig | null;
  retrievalProfile: "balanced" | "semantic-first";
  vectorMaxDistance: number;
  chatWaitMs: number;
  contextTokenBudget: number;
  worker: { id: string; concurrency: number; leaseMs: number };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = secret(env, "DATABASE_URL");
  if (!databaseUrl) throw new Error("Set DATABASE_URL (or DATABASE_URL_FILE)");
  const host = env.AVRAXE_HOST?.trim() || "127.0.0.1";
  // Binding beyond loopback is only for a container behind a TLS-terminating proxy.
  if (!LOOPBACK.has(host) && env.AVRAXE_BEHIND_PROXY !== "true") {
    throw new Error("Refusing to bind a non-loopback address without AVRAXE_BEHIND_PROXY=true");
  }
  const modelUrl = secret(env, "AVRAXE_MODEL_URL");
  const modelKey = secret(env, "AVRAXE_MODEL_KEY");
  if ((modelUrl === null) !== (modelKey === null)) throw new Error("Set both AVRAXE_MODEL_URL and AVRAXE_MODEL_KEY, or neither");
  // AVRAXE_EMBEDDING_* is the primary model. AVRAXE_EMBEDDING_NEXT_* configures a second model for a
  // versioned migration: it is backfilled alongside, activated explicitly, and can be rolled back.
  const embeddingConfig = (prefix: string) => {
    const url = secret(env, `${prefix}_URL`);
    const apiKey = secret(env, `${prefix}_KEY`);
    const model = env[`${prefix}_MODEL`]?.trim() || null;
    if ([url, apiKey, model].some((v) => v === null) && [url, apiKey, model].some((v) => v !== null)) {
      throw new Error(`Set all of ${prefix}_URL, ${prefix}_KEY and ${prefix}_MODEL, or none`);
    }
    return url && apiKey && model ? {
      url, apiKey, model, revision: env[`${prefix}_REVISION`]?.trim() ?? "",
      queryPrefix: env[`${prefix}_QUERY_PREFIX`] ?? "", passagePrefix: env[`${prefix}_PASSAGE_PREFIX`] ?? "",
    } : null;
  };
  const embedding = embeddingConfig("AVRAXE_EMBEDDING");
  const nextEmbedding = embeddingConfig("AVRAXE_EMBEDDING_NEXT");
  if (nextEmbedding && !embedding) throw new Error("AVRAXE_EMBEDDING_NEXT_* requires a primary AVRAXE_EMBEDDING_* model");
  const retrievalProfile = env.AVRAXE_RETRIEVAL_PROFILE || "balanced";
  if (retrievalProfile !== "balanced" && retrievalProfile !== "semantic-first") {
    throw new Error("AVRAXE_RETRIEVAL_PROFILE must be balanced or semantic-first");
  }
  const distance = env.AVRAXE_VECTOR_MAX_DISTANCE ? Number(env.AVRAXE_VECTOR_MAX_DISTANCE) : 0.35;
  if (!(distance > 0 && distance <= 2)) throw new Error("AVRAXE_VECTOR_MAX_DISTANCE must be in (0, 2]");
  return {
    databaseUrl,
    host,
    port: int(env, "AVRAXE_PORT", 3000, 1, 65535),
    model: modelUrl && modelKey ? { url: modelUrl, apiKey: modelKey, defaultModel: env.AVRAXE_MODEL?.trim() || null } : null,
    embedding,
    nextEmbedding,
    vectorMaxDistance: distance,
    retrievalProfile,
    contextTokenBudget: int(env, "AVRAXE_CONTEXT_TOKEN_BUDGET", DEFAULT_CONTEXT_TOKEN_BUDGET, 0, 32_000),
    chatWaitMs: int(env, "AVRAXE_CHAT_WAIT_MS", 60_000, 0, 300_000),
    worker: {
      id: env.AVRAXE_WORKER_ID?.trim() || `${hostname()}-${process.pid}`,
      concurrency: int(env, "AVRAXE_WORKER_CONCURRENCY", 2, 1, 64),
      leaseMs: int(env, "AVRAXE_LEASE_MS", 60_000, 5_000, 600_000),
    },
  };
}
