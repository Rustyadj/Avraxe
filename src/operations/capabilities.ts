import { createHash } from "node:crypto";
import { snapshot, type TimePoint } from "../memory/memory.ts";
import { recall } from "../memory/retrieval.ts";
import { instant, optionalText, text, uuid } from "../validate.ts";
import { captureCapability } from "./capture.ts";
import { healthCapability, parseHealthTargets } from "./health.ts";
import { parseRepositoryCollections, repositoryResearchCapability } from "./repository-research.ts";
import { parseResearchCollections, researchCapability } from "./research.ts";
import { SandboxClient } from "../sandbox/client.ts";
import { browserPageCapability, parseBrowserPages } from "./browser-page.ts";
import { githubSearch, parseGithubSearchGrants } from "./github-search.ts";
import { artifactInspection } from "./artifact-inspection.ts";
import { artifactCapability, workspaceCapability } from "./workspace.ts";
import { CapabilityRegistry, OperationFailure, type OperationContext } from "./registry.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const timePoint = (parameters: Record<string, unknown>): TimePoint => ({
  validAt: instant(parameters.validAt, "validAt"),
  knownAt: instant(parameters.knownAt, "knownAt"),
});
const missingRecord = () => new OperationFailure({
  cause: "missing_knowledge", code: "MEMORY_NOT_FOUND", message: "The approach did not identify an exact visible match",
});
const ready = async () => ({ available: true, reason: "The worker has this tenant-scoped database read" });

export function createCapabilityRegistry(config?: { healthTargets?: string; researchCollections?: string; repositoryCollections?: string; githubSearchGrants?: string; browserPages?: string; workspace?: Parameters<typeof workspaceCapability>[0] | undefined }): CapabilityRegistry {
  const registry = new CapabilityRegistry().register({
    id: "memory.verify",
    description: "Find and independently verify an exact agent or organization memory, optionally at two historical instants",
    validate(parameters) {
      const at = timePoint(parameters);
      return {
        content: text(parameters.content, "content"),
        source: optionalText(parameters.source, "source", 500),
        factKey: optionalText(parameters.factKey, "factKey", 200),
        validAt: at.validAt?.toISOString() ?? null,
        knownAt: at.knownAt?.toISOString() ?? null,
      };
    },
    approaches: [
      {
        id: "lexical-recall",
        description: "Rank visible candidates using the existing text retrieval engine",
        research: ready,
        async execute(parameters, { db, principal, agentId }) {
          const result = await recall(db, principal, agentId, parameters.content, timePoint(parameters));
          const match = result.results.find(({ memory }) => memory.content === parameters.content
            && (!parameters.source || parameters.source === memory.source) && (!parameters.factKey || parameters.factKey === memory.fact_key));
          if (!match) throw missingRecord();
          return { versionId: match.memory.id };
        },
      },
      {
        id: "exact-snapshot",
        description: "Compare the exact stored content within an authorized bitemporal snapshot",
        research: ready,
        async execute(parameters, { db, principal, agentId }) {
          const visible = await snapshot(db, principal, agentId, timePoint(parameters));
          const match = visible.find((memory) => memory.content === parameters.content
            && (!parameters.source || parameters.source === memory.source) && (!parameters.factKey || parameters.factKey === memory.fact_key));
          if (!match) throw missingRecord();
          return { versionId: match.id };
        },
      },
      {
        id: "keyed-fact",
        description: "Look up the stable fact key without relying on text ranking",
        async research(parameters) {
          return parameters.factKey ? { available: true, reason: "The objective contains a fact key" }
            : { available: false, reason: "The objective has no fact key" };
        },
        async execute(parameters, { db, principal, agentId }) {
          const at = timePoint(parameters);
          const { rows } = await db.query<{ id: string }>(
            `SELECT id FROM memory_versions
               WHERE tenant_id = $1 AND (agent_id = $2 OR scope = 'organization') AND fact_key = $3
                 AND content = $4 AND ($5::text IS NULL OR source = $5)
                 AND tstzrange(valid_from, valid_to) @> coalesce($6, statement_timestamp())
                 AND tstzrange(recorded_from, recorded_to) @> coalesce($7, statement_timestamp())
               ORDER BY recorded_from DESC, id LIMIT 1`,
            [principal.tenantId, agentId, parameters.factKey, parameters.content, parameters.source, at.validAt, at.knownAt],
          );
          if (!rows[0]) throw missingRecord();
          return { versionId: rows[0].id };
        },
      },
    ],
    verifier: {
      id: "authoritative-version-read",
      async check(parameters, candidate, { db, principal, agentId }: OperationContext) {
        const id = uuid(candidate.versionId, "versionId");
        const at = timePoint(parameters);
        const { rows } = await db.query<{ content: string; source: string; fact_key: string | null }>(
          `SELECT content, source, fact_key FROM memory_versions
             WHERE tenant_id = $1 AND (agent_id = $2 OR scope = 'organization') AND id = $3
               AND tstzrange(valid_from, valid_to) @> coalesce($4, statement_timestamp())
               AND tstzrange(recorded_from, recorded_to) @> coalesce($5, statement_timestamp())`,
          [principal.tenantId, agentId, id, at.validAt, at.knownAt],
        );
        const row = rows[0];
        if (!row || row.content !== parameters.content || (parameters.source && row.source !== parameters.source)
          || (parameters.factKey && row.fact_key !== parameters.factKey)) {
          throw new OperationFailure({
            cause: "verification_failed", code: "MEMORY_MISMATCH", message: "The authoritative read did not match the acceptance criteria",
          });
        }
        return { passed: true, facts: { versionId: id, contentSha256: digest(row.content), source: row.source,
          factKey: row.fact_key, validAt: parameters.validAt, knownAt: parameters.knownAt } };
      },
    },
  });
  registry.register(captureCapability);
  const targets = parseHealthTargets(config?.healthTargets);
  if (targets.length) registry.register(healthCapability(targets));
  if (targets.some((target) => target.repair)) registry.register(healthCapability(targets, true));
  const pages = parseBrowserPages(config?.browserPages);
  if (pages.length && config?.workspace) registry.register(browserPageCapability(pages,
    new SandboxClient({ url: config.workspace.url, token: config.workspace.token, timeoutMs: 5000, maxResponseBytes: 96_000 })));
  const search = parseGithubSearchGrants(config?.githubSearchGrants);
  if (search.length) registry.register(githubSearch(search));
  const repositories = parseRepositoryCollections(config?.repositoryCollections);
  if (repositories.length) registry.register(repositoryResearchCapability(repositories));
  const collections = parseResearchCollections(config?.researchCollections);
  if (collections.length) registry.register(researchCapability(collections));
  if (config?.workspace?.grants.length) registry.register(workspaceCapability(config.workspace));
  if (config?.workspace?.artifactGrants?.length) {
    registry.register(artifactCapability(config.workspace));
    registry.register(artifactInspection(config.workspace, "shell"));
    registry.register(artifactInspection(config.workspace, "browser"));
  }
  return registry;
}
