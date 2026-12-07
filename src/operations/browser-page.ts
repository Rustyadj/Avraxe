import { createHash } from "node:crypto";
import { withTransaction } from "../db/pool.ts";
import { badRequest } from "../errors.ts";
import { SandboxClient, type SandboxSession } from "../sandbox/client.ts";
import { object, text, uuid } from "../validate.ts";
import { OperationFailure, type Capability, type OperationContext } from "./registry.ts";
import { brokerSessionId } from "./workspace.ts";

type Grant = { tenantId: string; agentId: string; target: string; url: URL; selector: string };
const normalized = (value: string) => value.normalize("NFKC").replace(/\s+/gu, " ").trim();
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const fault = (cause: "authorization" | "security" | "tool_unavailable" | "technical" | "verification_failed",
  code: string, message: string, retryable = false) => new OperationFailure({ cause, code, message, ...(retryable ? { retryable } : {}) });

export function parseBrowserPages(raw: string | undefined): Grant[] {
  if (!raw) return [];
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries) || entries.length > 50) throw badRequest("Provide up to 50 browser page grants");
  return entries.map((candidate) => {
    const entry = object(candidate);
    const url = new URL(text(entry.url, "page URL", 1000));
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw badRequest("Page grants require exact HTTPS URLs");
    const selector = text(entry.selector ?? "body", "selector", 100);
    if (!/^(?:[a-z][a-z0-9]*|[.#][a-z][a-z0-9_-]*)$/i.test(selector)) throw badRequest("Provide a tag, class or element ID");
    return { tenantId: uuid(entry.tenantId, "tenantId"), agentId: uuid(entry.agentId, "agentId"),
      target: text(entry.target, "target", 100), url, selector };
  });
}

const BROWSER = String.raw`
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
const [path, href, selector, variant, contentType] = process.argv.slice(1);
const body = await readFile(path);
const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ javaScriptEnabled: false, serviceWorkers: 'block' });
  await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === href &&
    route.request().method() === 'GET' ? route.fulfill({ body, contentType }) : route.abort());
  if (variant === 'navigation') await page.goto(href, { waitUntil: 'domcontentloaded' });
  else if (contentType === 'text/html') await page.setContent(body.toString('utf8'), { waitUntil: 'domcontentloaded' });
  else await page.goto('data:text/plain;base64,' + body.toString('base64'));
  const locator = page.locator(selector).first();
  if (!await locator.isVisible()) throw new Error('The configured element was not visible');
  console.log(JSON.stringify((await locator.innerText()).slice(0, 4096)));
} finally { await browser.close(); }
`;

export function browserPageCapability(grants: Grant[], broker: SandboxClient, http: typeof fetch = fetch): Capability {
  const lookup = (tenant: string, agent: string | undefined, target: unknown) => grants.find((grant) =>
    grant.tenantId === tenant && grant.agentId === agent && grant.target === target);
  const granted = (parameters: Record<string, unknown>, { principal, agentId }: OperationContext) => {
    const grant = lookup(principal.tenantId, agentId, parameters.target);
    if (!grant) throw fault("authorization", "BROWSER_PAGE_DENIED", "The exact page is not granted to this agent");
    return grant;
  };
  const workspace = (grant: Grant) => "page-" + hash(JSON.stringify([grant.agentId, grant.target, grant.url.href])).slice(0, 32);
  const scoped = (session: SandboxSession, grant: Grant, context: OperationContext) => session.tenantId === context.principal.tenantId &&
    session.agentId === context.agentId && session.workspace === workspace(grant) &&
    session.profile === "browser" && session.network === "none";
  async function snapshot(grant: Grant, signal: AbortSignal) {
    const response = await http(grant.url, { redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) })
      .catch(() => { throw fault("tool_unavailable", "WEB_PAGE_UNREACHABLE", "The configured page could not be read", true); });
    const type = response.headers.get("content-type")?.split(";")[0]?.trim();
    if (!response.ok || !response.body || (type !== "text/html" && type !== "text/plain")) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        throw fault("authorization", "WEB_PAGE_ACCESS_DENIED", "The remote page denied access");
      }
      throw fault("technical", "WEB_PAGE_RESPONSE_UNUSABLE", "The page did not return supported public text");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 48000) throw fault("tool_unavailable", "WEB_PAGE_TOO_LARGE", "The page exceeded the configured read budget");
        chunks.push(value);
      }
      return { body: Buffer.concat(chunks), type };
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  return {
    id: "web.browser.quote",
    description: "Navigate an explicitly granted public page and independently verify a quotation from its rendered text",
    eligible: (parameters, principal) => Boolean(lookup(principal.tenantId, principal.agentId, parameters.target)),
    visible: (principal) => grants.some((g) => g.tenantId === principal.tenantId && (!principal.agentId || g.agentId === principal.agentId)),
    validate(parameters) { return { target: text(parameters.target, "target", 100), quote: normalized(text(parameters.quote, "quote", 240)) }; },
    approaches: [
      { id: "resume-navigation", reuse: true, variant: "navigation" },
      { id: "fresh-navigation", reuse: false, variant: "navigation" },
      { id: "fresh-document-render", reuse: false, variant: "document" },
    ].map(({ id, reuse, variant }) => ({
      id, description: `Use a ${reuse ? "recoverable" : "fresh"} isolated browser session with ${variant}`,
      async research(parameters, context) {
        const grant = granted(parameters, context);
        const profile = (await broker.profiles(grant.tenantId)).find(({ id: name }) => name === "browser");
        if (profile?.permitted === false) throw fault("authorization", "BROWSER_PROFILE_DENIED", "Infrastructure policy rejected browser access");
        const existing = reuse && (await broker.listSessions(grant.tenantId)).some((session) => scoped(session, grant, context) && !session.busy);
        const available = Boolean(profile?.available && profile.permitted && (!reuse || existing));
        return { available, reason: available ? "A permitted browser execution environment is available" : "The browser profile or reusable session is unavailable" };
      },
      async execute(parameters, context) {
        const grant = granted(parameters, context);
        const source = await snapshot(grant, context.signal);
        const session = await withTransaction(context.db, async (tx) => {
          await context.authorizeWrite(tx);
          return broker.openSession({ tenantId: grant.tenantId, agentId: grant.agentId,
            workspace: workspace(grant), profile: "browser", network: "none", ttlSeconds: 300, reuse });
        });
        const sessionId = brokerSessionId(session.sessionId);
        if (!scoped(session, grant, context)) throw fault("security", "BROWSER_SESSION_SCOPE_MISMATCH", "The returned browser session did not match the grant");
        const file = "page." + context.operationId;
        try {
          await withTransaction(context.db, async (tx) => {
            await context.authorizeWrite(tx);
            await broker.writeFile(grant.tenantId, sessionId, file, source.body, 0o600);
          });
          const result = await broker.exec(grant.tenantId, sessionId, {
            argv: ["/usr/bin/node", "--input-type=module", "-e", BROWSER, "/workspace/" + file,
              grant.url.href, grant.selector, variant, source.type],
            timeoutMs: 10000, maxOutputBytes: 16_000,
          }, context.signal);
          if (result.sessionId !== sessionId || result.exitCode !== 0 || result.timedOut || result.terminated ||
            result.stdoutTruncated || typeof result.auditId !== "string" || !result.auditId) {
            throw fault("technical", "BROWSER_EXECUTION_FAILED", "The isolated browser did not complete its read");
          }
          const rendered: unknown = JSON.parse(result.stdout);
          if (typeof rendered !== "string" || !normalized(rendered).includes(String(parameters.quote))) {
            throw fault("verification_failed", "BROWSER_QUOTE_NOT_VISIBLE", "The expected quotation was not visible");
          }
          return { sha256: hash(source.body), auditId: result.auditId, browserQuote: parameters.quote, durationMs: result.durationMs };
        } finally {
          await broker.exec(grant.tenantId, sessionId, {
            argv: ["/usr/bin/rm", "-f", "--", "/workspace/" + file], timeoutMs: 2000, maxOutputBytes: 512,
          }).catch(() => {});
          await broker.closeSession(grant.tenantId, sessionId).catch(() => {});
        }
      },
    })),
    verifier: {
      id: "fresh-public-source-read",
      async check(parameters, candidate, context) {
        const grant = granted(parameters, context);
        const { body } = await snapshot(grant, context.signal);
        if (hash(body) !== candidate.sha256 || !normalized(body.toString("utf8")).includes(String(parameters.quote)) ||
          candidate.browserQuote !== parameters.quote || typeof candidate.auditId !== "string" || !candidate.auditId) {
          throw fault("verification_failed", "WEB_SOURCE_CHANGED", "A fresh network read did not corroborate the browser result");
        }
        return { passed: true, facts: { url: grant.url.href, quote: parameters.quote, sha256: candidate.sha256,
          auditId: candidate.auditId, durationMs: candidate.durationMs } };
      },
    },
  };
}
