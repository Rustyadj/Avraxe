import { createHash } from "node:crypto";
import { badRequest } from "../errors.ts";
import { tokenize } from "../lib/knowledge/retrieval-ranking.ts";
import { object, text, uuid } from "../validate.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";

type Source = { owner: string; repository: string; revision: string; directory: string };
type Grant = { tenantId: string; agentId: string; id: string; sources: Source[] };
type Entry = { path: string; sha: string };
const SHA = /^[a-f0-9]{40}$/;
const FILE = /\.(?:md|rst|txt|ts|js|py|go|rs|sql)$/i;
const cleanFile = (path: string) => path.split("/").every((part) => /^[\p{L}\p{N}_. -]+$/u.test(part) && part !== "." && part !== "..");
const fault = (cause: "authorization" | "tool_unavailable" | "missing_knowledge" | "verification_failed", code: string, message: string, retryable = false) =>
  new OperationFailure({ cause, code, message, ...(retryable ? { retryable: true } : {}) });
const digest = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const blobId = (body: Buffer) => createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
const normalized = (input: string) => input.normalize("NFKC").replace(/\s+/gu, " ").trim();
const git = (s: Source) => `https://api.github.com/repos/${s.owner}/${s.repository}/git`;
const sourceId = (s: Source) => `${s.owner}/${s.repository}@${s.revision}:${s.directory}`;
const rawFile = (s: Source, path: string) =>
  `https://raw.githubusercontent.com/${s.owner}/${s.repository}/${s.revision}/${path.split("/").map(encodeURIComponent).join("/")}`;
const inside = (s: Source, path: string) => cleanFile(path) && (!s.directory || path.startsWith(s.directory + "/")) && FILE.test(path);

export function parseRepositoryCollections(raw: string | undefined): Grant[] {
  if (!raw) return [];
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries) || entries.length > 50) throw badRequest("Provide up to 50 repository collections");
  return entries.map((entry) => {
    const grant = object(entry);
    if (!Array.isArray(grant.sources) || grant.sources.length !== 3) throw badRequest("Provide three repository scopes");
    const sources = grant.sources.map((rawSource) => {
      const input = object(rawSource);
      const owner = text(input.owner, "owner", 100);
      const repository = text(input.repository, "repository", 100);
      const revision = text(input.revision, "revision", 40);
      const directory = input.directory === undefined ? "" : text(input.directory, "directory", 180);
      if (!/^[a-zA-Z0-9-]+$/.test(owner) || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(repository) ||
        !SHA.test(revision) || (directory && !cleanFile(directory))) throw badRequest("Invalid repository, immutable revision or directory scope");
      return { owner, repository, revision, directory };
    });
    if (new Set(sources.map(sourceId)).size !== 3) throw badRequest("Repository scopes must be distinct");
    return { tenantId: uuid(grant.tenantId, "tenantId"), agentId: uuid(grant.agentId, "agentId"),
      id: text(grant.id, "collection", 100), sources };
  });
}

export function repositoryResearchCapability(grants: Grant[], http: typeof fetch = fetch): Capability {
  const key = (tenant: string, agent: string, id: unknown) => JSON.stringify([tenant, agent, id]);
  const byKey = new Map(grants.map((item) => [key(item.tenantId, item.agentId, item.id), item]));
  if (byKey.size !== grants.length) throw badRequest("Duplicate repository collection");
  function lookup(parameters: Record<string, unknown>, context: OperationContext) {
    const grant = byKey.get(key(context.principal.tenantId, context.agentId, parameters.collection));
    if (!grant) throw fault("authorization", "REPOSITORY_NOT_GRANTED", "The agent has no grant for this public repository collection");
    return grant;
  }

  const read = (url: string, max: number, context: OperationContext) => readPublicGithub(url, max, context.signal, http);

  return {
    id: "research.repository.inspect",
    description: "Discover relevant public documentation and source files in granted immutable repositories and verify an evidence claim",
    eligible: (parameters, principal) => Boolean(principal.agentId && byKey.has(key(principal.tenantId, principal.agentId, parameters.collection))),
    visible: (principal) => grants.some((grant) => grant.tenantId === principal.tenantId && (!principal.agentId || grant.agentId === principal.agentId)),
    validate(parameters) {
      const query = text(parameters.query, "query", 300);
      const quote = normalized(text(parameters.quote, "quote", 500));
      if (!tokenize(query).length || quote.length < 16) throw badRequest("A search term and a quotation of at least 16 characters are required");
      return { query, quote, collection: text(parameters.collection, "collection", 100) };
    },
    approaches: [0, 1, 2].map((index) => ({
      id: `repository-scope-${index + 1}`,
      description: `Discover candidate files in public repository scope ${index + 1}`,
      async research(parameters, context) {
        return { available: true, reason: sourceId(lookup(parameters, context).sources[index]!) };
      },
      async execute(parameters, context) {
        const source = lookup(parameters, context).sources[index]!;
        const payload = object(JSON.parse((await read(`${git(source)}/trees/${source.revision}?recursive=1`, 2_000_000, context)).toString("utf8")));
        if (payload.truncated || !Array.isArray(payload.tree)) {
          throw fault("tool_unavailable", "REPOSITORY_TREE_INCOMPLETE", "The repository tree exceeded the discovery budget");
        }
        const terms = new Set(tokenize(String(parameters.query)));
        const found: (Entry & { score: number })[] = [];
        for (const entry of payload.tree) {
          if (entry?.type !== "blob" || entry.mode === "120000" || typeof entry.path !== "string" || typeof entry.sha !== "string" ||
            !SHA.test(entry.sha) || typeof entry.size !== "number" || entry.size > 100_000 || !inside(source, entry.path)) continue;
          const words = new Set(tokenize(entry.path.replace(/[._\/-]/g, " ")));
          const score = [...terms].filter((term) => words.has(term)).length;
          if (score) found.push({ path: entry.path, sha: entry.sha, score });
        }
        for (const item of found.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, 6)) {
          const body = await read(rawFile(source, item.path), 100_000, context);
          if (blobId(body) === item.sha && normalized(body.toString("utf8")).includes(String(parameters.quote))) {
            return { index, path: item.path, sha: item.sha, digest: digest(body) };
          }
        }
        throw fault("missing_knowledge", "REPOSITORY_EVIDENCE_NOT_FOUND", "No discovered document supported the requested evidence");
      },
    })),
    verifier: {
      id: "canonical-git-blob",
      async check(parameters, candidate, context) {
        const source = lookup(parameters, context).sources[Number(candidate.index)];
        const { path, sha } = candidate;
        if (!source || typeof path !== "string" || !inside(source, path) || typeof sha !== "string" || !SHA.test(sha)) {
          throw fault("verification_failed", "INVALID_REPOSITORY_EVIDENCE", "The discovered file identifier was invalid");
        }
        const blob = object(JSON.parse((await read(`${git(source)}/blobs/${sha}`, 170_000, context)).toString("utf8")));
        const body = typeof blob.content === "string" && blob.encoding === "base64" ? Buffer.from(blob.content, "base64") : Buffer.alloc(0);
        if (blob.sha !== sha || blobId(body) !== sha || digest(body) !== candidate.digest ||
          !normalized(body.toString("utf8")).includes(String(parameters.quote))) {
          throw fault("verification_failed", "REPOSITORY_BLOB_MISMATCH", "Canonical blob readback did not confirm the discovered evidence");
        }
        return { passed: true, facts: { revision: source.revision, url: rawFile(source, path), blob: sha,
          sha256: digest(body), quote: parameters.quote } };
      },
    },
  };
}

export async function readPublicGithub(url: string, max: number, signal: AbortSignal, http: typeof fetch = fetch): Promise<Buffer> {
  const external = new URL(url);
  if (external.protocol !== "https:" || !["api.github.com", "raw.githubusercontent.com"].includes(external.host) ||
    external.username || external.password) throw badRequest("Invalid GitHub source URL");
  const response = await http(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) })
    .catch(() => { throw fault("tool_unavailable", "PUBLIC_SOURCE_UNREACHABLE", "Public source could not be reached", true); });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    if (response.status === 401 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") !== "0")) {
      throw fault("authorization", "PUBLIC_SOURCE_DENIED", "The public source rejected access");
    }
    const retryable = [403, 408, 429, 502, 503, 504].includes(response.status);
    throw fault("tool_unavailable", "PUBLIC_SOURCE_HTTP_" + response.status, "The public source did not return usable content", retryable);
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw fault("tool_unavailable", "PUBLIC_SOURCE_LIMIT", "Public source exceeded the read budget");
      parts.push(value);
    }
    return Buffer.concat(parts);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
