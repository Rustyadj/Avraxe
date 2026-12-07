import { createHash } from "node:crypto";
import { badRequest } from "../errors.ts";
import { object, text, uuid } from "../validate.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";

type Collection = { tenantId: string; agentId: string; id: string; sources: URL[]; corroboration: URL };

function sourceUrl(value: unknown): URL {
  const url = new URL(text(value, "research source", 1000));
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw badRequest("Research sources must be exact HTTPS URLs without credentials, query strings, or fragments");
  }
  return url;
}

export function parseResearchCollections(raw: string | undefined): Collection[] {
  if (!raw) return [];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || value.length > 100) throw badRequest("Research collections must be an array of up to 100 entries");
  return value.map((entry) => {
    const collection = object(entry);
    if (!Array.isArray(collection.sources) || collection.sources.length !== 3) throw badRequest("Supply three research sources");
    const sources = collection.sources.map(sourceUrl);
    const corroboration = sourceUrl(collection.corroboration);
    if (new Set([...sources, corroboration].map((source) => source.href)).size !== 4 ||
      sources.some((source) => source.origin === corroboration.origin)) {
      throw badRequest("Corroboration must use a separate publisher and all source URLs must be distinct");
    }
    return { tenantId: uuid(collection.tenantId, "tenantId"), agentId: uuid(collection.agentId, "agentId"),
      id: text(collection.id, "collection", 100), sources, corroboration };
  });
}

const canonical = (input: string) => input.normalize("NFKC").replace(/\s+/gu, " ").trim();

async function examine(url: URL, quote: string, signal: AbortSignal, request: typeof fetch) {
  const response = await request(url, { redirect: "error", cache: "no-store",
    headers: { accept: "text/plain, text/markdown" }, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    .catch(() => { throw new OperationFailure({ cause: "tool_unavailable", code: "SOURCE_UNREACHABLE", retryable: true, message: "Research source could not be read" }); });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new OperationFailure({ cause: "authorization", code: "SOURCE_DENIED", message: "Research source denied access" });
  }
  if (!response.ok || !response.body || !/^text\/(plain|markdown)\b/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new OperationFailure({ cause: "tool_unavailable", code: "SOURCE_NOT_TEXT", message: "Research source did not return accessible text" });
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 256_000) throw new OperationFailure({ cause: "tool_unavailable", code: "SOURCE_TOO_LARGE", message: "Research source exceeded the read limit" });
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  const content = canonical(bytes.toString("utf8"));
  if (!content.includes(quote)) throw new OperationFailure({
    cause: "missing_knowledge", code: "QUOTE_NOT_FOUND", message: "The expected quotation was absent from the source",
  });
  return { url: url.href, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function researchCapability(collections: Collection[], request: typeof fetch = fetch): Capability {
  const key = (tenant: string, agent: string, id: string) => JSON.stringify([tenant, agent, id]);
  const index = new Map(collections.map((item) => [key(item.tenantId, item.agentId, item.id), item]));
  if (index.size !== collections.length) throw badRequest("Duplicate research collection");
  function lookup(parameters: Record<string, unknown>, context: OperationContext) {
    const item = index.get(key(context.principal.tenantId, context.agentId, String(parameters.collection)));
    if (!item) throw new OperationFailure({ cause: "authorization", code: "COLLECTION_NOT_GRANTED", message: "The agent has no grant for this source collection" });
    return item;
  }
  return {
    id: "research.verify_quote",
    description: "Find a quotation in configured documentation and corroborate it against a separately configured publisher",
    eligible: (parameters, principal) => Boolean(principal.agentId && index.has(key(principal.tenantId, principal.agentId, String(parameters.collection)))),
    visible: (principal) => collections.some((item) => item.tenantId === principal.tenantId && (!principal.agentId || item.agentId === principal.agentId)),
    validate(parameters) {
      const quote = canonical(text(parameters.quote, "quote", 500));
      if (quote.length < 16) throw badRequest("Research quotations must have at least 16 characters");
      return { quote, collection: text(parameters.collection, "collection", 100) };
    },
    approaches: [0, 1, 2].map((idx) => ({
      id: `publisher-source-${idx + 1}`,
      description: `Check configured research source ${idx + 1}`,
      async research(parameters, context) {
        const source = lookup(parameters, context).sources[idx]!;
        return { available: true, reason: `A trusted source is configured at ${source.href}` };
      },
      async execute(parameters, context) {
        const source = lookup(parameters, context).sources[idx]!;
        return examine(source, String(parameters.quote), context.signal, request);
      },
    })),
    verifier: {
      id: "independent-publisher",
      async check(parameters, candidate, context) {
        const collection = lookup(parameters, context);
        const verified = await examine(collection.corroboration, String(parameters.quote), context.signal, request);
        return { passed: true, facts: { collection: collection.id, quote: parameters.quote, source: candidate, corroboration: verified } };
      },
    },
  };
}
