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
      if (!response.ok) throw new Error(`Embedding request failed: ${response.status}`);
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
