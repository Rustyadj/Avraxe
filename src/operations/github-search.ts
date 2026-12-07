import { badRequest } from "../errors.ts";
import { object, text, uuid } from "../validate.ts";
import { readPublicGithub } from "./repository-research.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";

const handle = /^[a-zA-Z0-9-]{1,39}$/;
const repository = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;
const words = (value: string) => [...new Set(value.toLowerCase().match(/[a-z0-9]{2,32}/g) ?? [])].slice(0, 6);
type Grant = { tenantId: string; agentId: string; owner: string };
type Repository = { id: number; name: string; full_name: string; private: false; description?: string };

export function parseGithubSearchGrants(raw: string | undefined): Grant[] {
  if (!raw) return [];
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries) || entries.length > 50) throw badRequest("Provide up to 50 GitHub search grants");
  return entries.map((candidate) => {
    const entry = object(candidate);
    const owner = text(entry.owner, "GitHub owner", 39);
    if (!handle.test(owner)) throw badRequest("Invalid GitHub owner");
    return { tenantId: uuid(entry.tenantId, "tenantId"), agentId: uuid(entry.agentId, "agentId"), owner: owner.toLowerCase() };
  });
}

function relevant(item: unknown, owner: string, query: string): item is Repository {
  if (!item || typeof item !== "object") return false;
  const row = item as Record<string, unknown>;
  return Number.isSafeInteger(row.id) && row.private === false && typeof row.name === "string" && repository.test(row.name) &&
    typeof row.full_name === "string" && row.full_name.toLowerCase() === `${owner}/${row.name.toLowerCase()}` &&
    words(query).every((word) => `${row.name} ${String(row.description ?? "")}`.toLowerCase().includes(word));
}

export function githubSearch(grants: Grant[], http: typeof fetch = fetch): Capability {
  const find = (tenantId: string, agentId: string | undefined, owner: unknown) =>
    grants.some((g) => g.tenantId === tenantId && g.agentId === agentId && g.owner === owner);
  const permitted = (parameters: Record<string, unknown>, context: OperationContext) => {
    if (!find(context.principal.tenantId, context.agentId, parameters.owner)) {
      throw new OperationFailure({ cause: "authorization", code: "WEB_SEARCH_NOT_GRANTED", message: "This agent has no search grant for the requested GitHub owner" });
    }
    return String(parameters.owner);
  };
  const methods = [
    { id: "search-names", filter: "in:name" },
    { id: "search-descriptions", filter: "in:description" },
    { id: "browse-owner-catalog", filter: null },
  ] as const;
  const read = async (url: string, context: OperationContext): Promise<unknown> =>
    JSON.parse((await readPublicGithub(url, 768_000, context.signal, http)).toString("utf8"));
  return {
    id: "web.github.search",
    description: "Find public software repositories from a granted publisher and verify the result against canonical metadata",
    eligible: (parameters, principal) => find(principal.tenantId, principal.agentId, parameters.owner),
    visible: (principal) => grants.some((g) => g.tenantId === principal.tenantId && (!principal.agentId || g.agentId === principal.agentId)),
    validate(parameters) {
      const owner = text(parameters.owner, "owner", 39).toLowerCase();
      const query = words(text(parameters.query, "query", 160)).join(" ");
      if (!handle.test(owner) || !query) throw badRequest("Provide a publisher and a software search query");
      return { owner, query };
    },
    approaches: methods.map(({ id, filter }) => ({
      id, description: filter ? `Search GitHub by ${filter.split(":")[1]}` : "Inspect the publisher's public repository catalog",
      async research(parameters, context) {
        permitted(parameters, context);
        return { available: true, reason: "The publisher is granted for public read-only discovery" };
      },
      async execute(parameters, context) {
        const owner = permitted(parameters, context);
        const query = String(parameters.query);
        const params = new URLSearchParams({ q: `${query} user:${owner} ${filter ?? ""}`, per_page: "10" });
        const url = filter ? "https://api.github.com/search/repositories?" + params
          : `https://api.github.com/users/${owner}/repos?per_page=50&type=owner`;
        const value = await read(url, context);
        const items = filter ? object(value).items : value;
        const candidate = Array.isArray(items) ? items.find((item) => relevant(item, owner, query)) : null;
        if (!candidate) throw new OperationFailure({ cause: "missing_knowledge", code: "PUBLIC_REPOSITORY_NOT_FOUND", message: "No repository matched the granted publisher and query" });
        return { name: candidate.name, id: candidate.id };
      },
    })),
    verifier: {
      id: "canonical-public-repository",
      async check(parameters, candidate, context) {
        const owner = permitted(parameters, context);
        if (typeof candidate.name !== "string" || !repository.test(candidate.name)) {
          throw new OperationFailure({ cause: "verification_failed", code: "INVALID_REPOSITORY_CANDIDATE", message: "Search result repository identity was invalid" });
        }
        const found = await read(`https://api.github.com/repos/${owner}/${candidate.name}`, context);
        if (!relevant(found, owner, String(parameters.query)) || found.id !== candidate.id) {
          throw new OperationFailure({ cause: "verification_failed", code: "REPOSITORY_METADATA_MISMATCH", message: "Canonical metadata did not confirm the search result" });
        }
        return { passed: true, facts: { repositoryId: found.id, repository: found.full_name,
          url: `https://github.com/${found.full_name}`, query: parameters.query } };
      },
    },
  };
}
