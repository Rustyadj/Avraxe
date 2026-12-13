import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { testDatabase, tenant } from "./helpers.ts";
import type { Db } from "../src/db/pool.ts";
import { createAgent } from "../src/agents/agents.ts";
import { authenticate, createPrincipal } from "../src/identity/principals.ts";
import {
  closeEngagement, createEngagement, engagementReport, listActivity, listEngagements, reportFinding, runAssessmentCommand,
  verifyFinding, type AssessmentRunner,
} from "../src/security/engagements.ts";

let db: Db;
let drop: () => Promise<void>;
before(async () => ({ db, drop } = await testDatabase()));
after(async () => drop?.());

const day = 24 * 3600 * 1000;
const errorCode = (code: string) => (e: unknown) => (e as { code?: string }).code === code;

async function setup() {
  const { principal: owner } = await tenant(db, "Sec");
  const agent = await createAgent(db, owner, { name: "Red", role: "Security assessment" });
  const bound = await createPrincipal(db, owner, { name: "Red runtime", role: "operator", agentId: agent.id });
  const reviewer = await createPrincipal(db, owner, { name: "Reviewer", role: "operator" });
  const viewer = await createPrincipal(db, owner, { name: "Viewer", role: "viewer" });
  const as = async (p: { token: string }) => authenticate(db, "Bearer " + p.token);
  return { owner, agent, agentPrincipal: await as(bound), reviewer: await as(reviewer), viewer: await as(viewer) };
}

function fakeRunner() {
  const calls: { egressScope: string[]; command: string }[] = [];
  const runner: AssessmentRunner = {
    async run(scope, command) {
      calls.push({ egressScope: scope.egressScope, command });
      return { sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e", exitCode: 0, stdout: `ran: ${command}`, stderr: "", timedOut: false };
    },
  };
  return { runner, calls };
}

const engagementBody = (over: Record<string, unknown> = {}) => ({
  title: "Staging web assessment", scope: ["staging.example.com", "*.lab.example.com", "!admin.lab.example.com"],
  rulesOfEngagement: "HTTP(S) only, no denial of service, business hours", authorizationReference: "SOW-2026-12 signed by owner",
  endsAt: Date.now() + 2 * day, ...over,
});

test("only an owner authorizes an engagement; scope and window are validated", async () => {
  const { owner, agent, agentPrincipal, reviewer } = await setup();
  await assert.rejects(createEngagement(db, agentPrincipal, agent.id, engagementBody()), /forbidden|Forbidden/i);
  await assert.rejects(createEngagement(db, reviewer, agent.id, engagementBody()), /forbidden|Forbidden/i);
  await assert.rejects(createEngagement(db, owner, agent.id, engagementBody({ scope: ["*"] })), /not a host pattern/);
  await assert.rejects(createEngagement(db, owner, agent.id, engagementBody({ endsAt: Date.now() + 31 * day })), /30 days/);
  await assert.rejects(createEngagement(db, owner, agent.id, engagementBody({ authorizationReference: "" })), /Authorization reference/);
  const e = await createEngagement(db, owner, agent.id, engagementBody());
  assert.deepEqual(e.scope, ["!admin.lab.example.com", "*.lab.example.com", "staging.example.com"]);
  assert.equal(e.authorized_by, owner.principalId);
  assert.equal((await listEngagements(db, agentPrincipal)).length, 1, "the agent sees its own engagements");
  const { principal: stranger } = await tenant(db, "Other");
  await assert.rejects(engagementReport(db, stranger, e.id), /not found/i, "tenant isolation");
});

test("commands run only in an active window with the engagement scope, and are recorded", async () => {
  const { owner, agent, agentPrincipal, viewer } = await setup();
  const { runner, calls } = fakeRunner();
  const e = await createEngagement(db, owner, agent.id, engagementBody());
  await assert.rejects(runAssessmentCommand(db, viewer, e.id, "whatweb https://staging.example.com", runner), /forbidden/i);
  const out = await runAssessmentCommand(db, agentPrincipal, e.id, "whatweb https://staging.example.com", runner);
  assert.equal(out.exitCode, 0);
  assert.deepEqual(calls[0]!.egressScope, e.scope, "the runner receives exactly the authorized scope");
  const log = await listActivity(db, owner, e.id);
  assert.equal(log.length, 1);
  assert.match(log[0]!.output_sha256, /^[0-9a-f]{64}$/);
  assert.equal(log[0]!.principal_id, agentPrincipal.principalId);
  await assert.rejects(runAssessmentCommand(db, agentPrincipal, e.id, "id", undefined), errorCode("ASSESSMENT_RUNNER_UNAVAILABLE"));

  const future = await createEngagement(db, owner, agent.id, engagementBody({ startsAt: Date.now() + day }));
  await assert.rejects(runAssessmentCommand(db, agentPrincipal, future.id, "id", runner), errorCode("ENGAGEMENT_NOT_STARTED"));
  await assert.rejects(closeEngagement(db, agentPrincipal, e.id, true), /forbidden/i, "the agent cannot end its own authorization");
  await closeEngagement(db, owner, e.id, true);
  await assert.rejects(runAssessmentCommand(db, agentPrincipal, e.id, "id", runner), errorCode("ENGAGEMENT_NOT_ACTIVE"));
  await assert.rejects(closeEngagement(db, owner, e.id, false), /not active/);
  assert.equal(calls.length, 1, "nothing ran after revocation");
});

test("findings stay in scope, need independent verification, and only confirmed ones are remembered", async () => {
  const { owner, agent, agentPrincipal, reviewer } = await setup();
  const { runner } = fakeRunner();
  const e = await createEngagement(db, owner, agent.id, engagementBody());
  const { activityId } = await runAssessmentCommand(db, agentPrincipal, e.id, "curl -sI https://api.lab.example.com", runner);
  const finding = (over: Record<string, unknown> = {}) => ({
    title: "Missing HSTS", severity: "low", target: "https://api.lab.example.com/login", description: "No Strict-Transport-Security header",
    evidence: "HTTP/2 200 without strict-transport-security", activityIds: [activityId], ...over,
  });
  await assert.rejects(reportFinding(db, agentPrincipal, e.id, finding({ target: "https://admin.lab.example.com" })), errorCode("OUT_OF_SCOPE"));
  await assert.rejects(reportFinding(db, agentPrincipal, e.id, finding({ target: "evil.example.org" })), errorCode("OUT_OF_SCOPE"));
  await assert.rejects(reportFinding(db, agentPrincipal, e.id, finding({ severity: "urgent" })), /Severity/);
  await assert.rejects(reportFinding(db, agentPrincipal, e.id, finding({ activityIds: ["999999"] })), /belong to this engagement/);

  const reported = await reportFinding(db, agentPrincipal, e.id, finding());
  const second = await reportFinding(db, agentPrincipal, e.id, finding({ title: "Verbose server banner", severity: "info" }));
  assert.equal(reported.status, "reported");
  await assert.rejects(verifyFinding(db, agentPrincipal, e.id, reported.id, { verdict: "confirmed", evidence: "I agree with myself" }),
    errorCode("INDEPENDENT_VERIFICATION_REQUIRED"));
  // The database refuses self-verification even if application checks were bypassed.
  await assert.rejects(db.query("UPDATE security_findings SET status = 'confirmed', verified_by = reported_by WHERE id = $1", [reported.id]),
    /check constraint/);

  const confirmed = await verifyFinding(db, reviewer, e.id, reported.id, { verdict: "confirmed", evidence: "Reproduced: curl -sI shows no HSTS" });
  assert.equal(confirmed.status, "confirmed");
  assert.ok(confirmed.memory_id, "confirmed findings become memory");
  const memory = (await db.query("SELECT content, source FROM memory_versions WHERE id = $1", [confirmed.memory_id])).rows[0];
  assert.match(memory.content, /Confirmed low security finding on https:\/\/api\.lab\.example\.com\/login/);
  assert.equal(memory.source, `security-engagement:${e.id}`);
  const rejected = await verifyFinding(db, reviewer, e.id, second.id, { verdict: "rejected", evidence: "Banner is generic" });
  assert.equal(rejected.memory_id, null);
  await assert.rejects(verifyFinding(db, reviewer, e.id, reported.id, { verdict: "rejected", evidence: "again" }), /already verified/);

  const report = await engagementReport(db, owner, e.id);
  assert.deepEqual(report.summary, { ...report.summary, confirmed: 1, rejected: 1, unverified: 0, commands: 1 });
  assert.deepEqual(report.confirmed.map((f) => f.title), ["Missing HSTS"]);
  assert.equal(report.usage.costUsd, null, "no recorded usage means unknown cost, not zero");
});
