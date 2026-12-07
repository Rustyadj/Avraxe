import { createHash } from "node:crypto";
import { withTransaction } from "../db/pool.ts";
import { badRequest } from "../errors.ts";
import { SandboxClient, type SandboxSession } from "../sandbox/client.ts";
import { text, uuid } from "../validate.ts";
import { operationDetails } from "./kernel.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";
import { artifactWorkspace, brokerSessionId, type BrokerOptions, type WorkspaceGrant } from "./workspace.ts";

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const fault = (cause: "authorization" | "security" | "tool_unavailable" | "technical" | "verification_failed",
  code: string, message: string) => new OperationFailure({ cause, code, message });

// The page runs offline and the artifact is provided as text through a DOM field.
// Browser control code and executable arguments are owned by the kernel.
const BROWSER_SCRIPT = String.raw`
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const original = await readFile(process.argv[1]);
const content = original.toString('utf8');
if (!Buffer.from(content).equals(original)) throw new Error('Artifact is not UTF-8');
const html = '<label for="text">Artifact</label><textarea id="text"></textarea><button>Inspect</button><pre id="output"></pre>' +
  '<script>document.querySelector("button").onclick = () => { document.getElementById("output").textContent = document.getElementById("text").value; };</script>';
const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  if (process.argv[2] === 'navigation') await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  else await page.setContent(html);
  await page.getByLabel('Artifact').fill(content);
  await page.getByRole('button', { name: 'Inspect' }).click();
  const viewed = await page.locator('#output').textContent();
  console.log(createHash('sha256').update(viewed).digest('hex'));
} finally { await browser.close(); }
`;

export function artifactInspection(config: BrokerOptions, tool: "shell" | "browser"): Capability {
  const broker = new SandboxClient({ url: config.url, token: config.token, timeoutMs: 5000, maxResponseBytes: 96_000 });
  const grants = config.artifactGrants ?? [];
  const grantFor = (parameters: Record<string, unknown>, context: OperationContext) => {
    const grant = grants.find((g) => g.tenantId === context.principal.tenantId && g.agentId === context.agentId && g.id === parameters.target);
    if (!grant) throw fault("authorization", "ARTIFACT_INSPECTION_DENIED", "The agent has no grant for this artifact workspace");
    return grant;
  };

  async function source(parameters: Record<string, unknown>, context: OperationContext) {
    const grant = grantFor(parameters, context);
    const id = uuid(parameters.artifactOperationId, "artifactOperationId");
    const record = await operationDetails(context.db, context.principal, id);
    const expected = record.evidence?.facts.sha256;
    const path = `${grant.file}.${id}`;
    if (record.task.agent_id !== grant.agentId || record.task.input.operation?.capability !== "workspace.artifact.create" ||
      record.task.operation_stage !== "VERIFIED_COMPLETE" || record.evidence?.facts.target !== grant.id ||
      record.evidence.facts.path !== path || typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) {
      throw fault("verification_failed", "ARTIFACT_SOURCE_NOT_VERIFIED", "The source operation has no compatible verified artifact");
    }
    return { grant, expected, path };
  }
  function scoped(session: SandboxSession, grant: WorkspaceGrant) {
    return session.agentId === grant.agentId && session.tenantId === grant.tenantId &&
      session.workspace === artifactWorkspace(grant) && session.profile === tool && session.network === "none";
  }
  async function active(grant: WorkspaceGrant) {
    return (await broker.listSessions(grant.tenantId)).find((session) => scoped(session, grant) && !session.busy);
  }
  const recipes = [
    { id: "reuse-native-tool", fresh: false, alternate: false },
    { id: "fresh-alternate-tool", fresh: true, alternate: true },
    { id: "fresh-native-tool", fresh: true, alternate: false },
  ] as const;

  return {
    id: `workspace.${tool}.inspect`,
    description: `Inspect a previously verified artifact through the broker's ${tool} profile and independently compare its original bytes`,
    eligible: (parameters, principal) => grants.some((g) => g.tenantId === principal.tenantId && g.agentId === principal.agentId && g.id === parameters.target),
    visible: (principal) => grants.some((g) => g.tenantId === principal.tenantId && (!principal.agentId || g.agentId === principal.agentId)),
    validate(parameters) {
      const target = text(parameters.target, "target", 100);
      const artifactOperationId = uuid(parameters.artifactOperationId, "artifactOperationId");
      if (Object.keys(parameters).some((key) => key !== "target" && key !== "artifactOperationId")) {
        throw badRequest("Artifact inspection accepts a grant and a verified artifact operation ID");
      }
      return { target, artifactOperationId };
    },
    approaches: recipes.map((recipe) => ({
      id: recipe.id,
      description: recipe.fresh ? `Provision a fresh isolated ${tool} session for an independent attempt` : `Reuse an idle scoped ${tool} session`,
      async research(parameters, context) {
        const { grant } = await source(parameters, context);
        const profile = (await broker.profiles(grant.tenantId)).find(({ id }) => id === tool);
        if (profile && profile.permitted === false) throw fault("authorization", "BROKER_PROFILE_DENIED", "The infrastructure policy denies this profile");
        const available = Boolean(profile?.available && profile.permitted && (recipe.fresh || await active(grant)));
        return { available, reason: available ? "The broker reported a permitted, available execution route" : "The session or profile is currently unavailable" };
      },
      async execute(parameters, context) {
        const { grant, path, expected } = await source(parameters, context);
        const session = recipe.fresh ? await withTransaction(context.db, async (tx) => {
          await context.authorizeWrite(tx);
          return broker.openSession({ tenantId: grant.tenantId, agentId: grant.agentId, workspace: artifactWorkspace(grant),
            profile: tool, network: "none", reuse: false, ttlSeconds: 300 });
        }) : await active(grant);
        if (!session) throw fault("tool_unavailable", "BROKER_SESSION_UNAVAILABLE", "No matching sandbox session remained available");
        const id = brokerSessionId(session.sessionId);
        if (!scoped(session, grant)) throw fault("security", "BROKER_SESSION_SCOPE_MISMATCH", "The broker returned a mismatched session");
        try {
          const absolute = "/workspace/" + path;
          const argv = tool === "browser"
            ? ["/usr/bin/node", "--input-type=module", "-e", BROWSER_SCRIPT, absolute, recipe.alternate ? "document" : "navigation"]
            : recipe.alternate
              ? ["/usr/bin/python3", "-I", "-c", "import hashlib,sys; print(hashlib.sha256(open(sys.argv[1], 'rb').read()).hexdigest())", absolute]
              : ["/usr/bin/sha256sum", "--", absolute];
          const result = await broker.exec(grant.tenantId, id, { argv, timeoutMs: 10000, maxOutputBytes: 1024 }, context.signal);
          const observed = result.stdout?.trim().split(/\s+/)[0];
          if (result.sessionId !== id || result.exitCode !== 0 || result.timedOut || result.terminated || result.stdoutTruncated ||
            typeof result.auditId !== "string" || !result.auditId || observed !== expected) {
            throw fault("technical", "BROKER_TOOL_RESULT_FAILED", "The actual tool execution did not return the expected artifact digest");
          }
          return { auditId: result.auditId, observed, sessionId: id, fresh: recipe.fresh, durationMs: result.durationMs };
        } catch (error) {
          if (recipe.fresh) await broker.closeSession(grant.tenantId, id).catch(() => {});
          throw error;
        }
      },
    })),
    verifier: {
      id: "independent-broker-artifact-read",
      async check(parameters, candidate, context) {
        const { grant, path, expected } = await source(parameters, context);
        const id = brokerSessionId(candidate.sessionId);
        try {
          const session = await broker.getSession(grant.tenantId, id);
          if (!scoped(session, grant) || session.sessionId !== id) throw fault("security", "BROKER_SESSION_SCOPE_MISMATCH", "The broker returned a mismatched session");
          const bytes = await broker.readFile(grant.tenantId, id, path);
          if (bytes.length > 4000 || sha256(bytes) !== expected || candidate.observed !== expected ||
            typeof candidate.auditId !== "string" || !candidate.auditId) {
            throw fault("verification_failed", "ARTIFACT_INSPECTION_FAILED", "The independent byte read disagreed with the tool result");
          }
          return { passed: true, facts: { artifactOperationId: parameters.artifactOperationId, sha256: expected, bytes: bytes.length,
            auditId: candidate.auditId, tool, durationMs: candidate.durationMs } };
        } finally {
          if (candidate.fresh === true) await broker.closeSession(grant.tenantId, id).catch(() => {});
        }
      },
    },
  };
}
