/**
 * Second-stage relevance scoring over the fused candidates. Absent unless a
 * rerank endpoint is configured. The widely implemented request shape
 * (Cohere, Jina, Hugging Face TEI, vLLM) is `POST {model, query, documents}`
 * returning `{results: [{index, relevance_score}]}`.
 */
export interface Reranker {
  readonly model: string;
  /** One score per document, in input order. */
  score(query: string, documents: string[], signal?: AbortSignal): Promise<number[]>;
}

export function httpReranker(options: { url: string; model: string; apiKey: string; timeoutMs?: number }): Reranker {
  return {
    model: options.model,
    async score(query, documents, signal) {
      const response = await fetch(options.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify({ model: options.model, query, documents }),
        redirect: "error",
        signal: signal ?? AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      if (!response.ok) throw new Error(`Rerank request failed (HTTP ${response.status})`);
      const json = (await response.json()) as { results?: { index: unknown; relevance_score: unknown }[] };
      const scores = new Array<number>(documents.length).fill(Number.NaN);
      for (const item of json.results ?? []) {
        if (!Number.isInteger(item.index) || (item.index as number) < 0 || (item.index as number) >= documents.length ||
          typeof item.relevance_score !== "number" || !Number.isFinite(item.relevance_score)) throw new Error("Invalid rerank response");
        scores[item.index as number] = item.relevance_score;
      }
      if (scores.some(Number.isNaN)) throw new Error("Incomplete rerank response");
      return scores;
    },
  };
}
