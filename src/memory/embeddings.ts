import { createHash } from "node:crypto";

/** Turns text into vectors. Absent unless an embedding endpoint is configured. */
export interface Embedder {
  readonly model: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

/** OpenAI-compatible `POST /embeddings`. */
export function openAiCompatibleEmbedder(options: { url: string; apiKey: string; model: string; timeoutMs?: number }): Embedder {
  return {
    model: options.model,
    async embed(texts, signal) {
      const response = await fetch(options.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify({ model: options.model, input: texts }),
        signal: signal ?? AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
      if (!response.ok) throw new Error(`Embedding request failed (HTTP ${response.status})`);
      const json = (await response.json()) as { data?: { index: number; embedding: unknown }[] };
      const data = json.data;
      if (!Array.isArray(data) || data.length !== texts.length) throw new Error("Invalid embedding response");
      const vectors = new Array<number[]>(texts.length);
      for (const item of data) {
        if (!Array.isArray(item.embedding) || !item.embedding.every((x) => typeof x === "number" && Number.isFinite(x))) {
          throw new Error("Invalid embedding vector");
        }
        vectors[item.index] = item.embedding as number[];
      }
      return vectors;
    },
  };
}

export const toVectorLiteral = (v: number[]) => `[${v.join(",")}]`;


type CachedEmbedding = { expiresAt: number; vector: Promise<number[]> };
const queryCache = new WeakMap<Embedder, Map<string, CachedEmbedding>>();
const CACHE_SIZE = 256;
const CACHE_TTL_MS = 60_000;

/** Cache embeddings only. Visibility, ranking, and knowledge clocks are always queried afresh. */
export async function embedQuery(embedder: Embedder, tenant: string, agent: string, query: string): Promise<number[]> {
  let cache = queryCache.get(embedder);
  if (!cache) {
    cache = new Map();
    queryCache.set(embedder, cache);
  }
  const key = createHash("sha256").update(JSON.stringify([tenant, agent, embedder.model, query])).digest("hex");
  const existing = cache.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.vector;
  cache.delete(key);
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
  const vector = Promise.resolve().then(async () => {
    const [values] = await embedder.embed([query]);
    if (!values?.length || values.length > 16000 || values.some((value) => !Number.isFinite(value) || Math.abs(value) > 3e38)) {
      throw new Error("Invalid query embedding");
    }
    return values;
  });
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, vector });
  try {
    return await vector;
  } catch (error) {
    if (cache.get(key)?.vector === vector) cache.delete(key);
    throw error;
  }
}
