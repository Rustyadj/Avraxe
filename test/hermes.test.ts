import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { hermesRuntimeFromEnv } from "../src/runtimes/hermes.ts";

test("Hermes uses broker scope, keeps prompt text out of audit arguments and closes failed sessions", async () => {
  const tenantId = randomUUID(), agentId = randomUUID(), sessionId = randomUUID();
  const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
  const answers = [
    { sessionId, exitCode: 0, stdout: '{"rationale":"verified plan"}', stderr: "" },
    { sessionId, exitCode: 1, stdout: "", stderr: "401 invalid API key: secret" },
  ];
  const server = createServer(async (req, res) => {
    const raw: Buffer[] = [];
    for await (const chunk of req) raw.push(chunk);
    const body = raw.length ? JSON.parse(Buffer.concat(raw).toString("utf8")) : {};
    calls.push({ method: req.method!, url: req.url!, body });
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/sessions") res.end(JSON.stringify({ ...body, sessionId }));
    else if (req.url?.endsWith("/exec/stream")) {
      res.setHeader("content-type", "application/x-ndjson");
      const { stdout, stderr, ...answer } = answers.shift()!;
      for (const [stream, data] of [["stdout", stdout], ["stderr", stderr]]) {
        res.write(JSON.stringify({ type: "output", stream, data }) + "\n");
      }
      res.end(JSON.stringify({ type: "exit", ...answer }) + "\n");
    }
    else res.end('{"closed":true}');
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const runtime = hermesRuntimeFromEnv({
      AVRAXE_HERMES_AGENT_GRANTS: JSON.stringify([{ tenantId, agentId, provider: "openrouter" }]),
      AVRAXE_SANDBOX_URL: "http://127.0.0.1:" + address.port,
      AVRAXE_SANDBOX_TOKEN: "fixture-token",
    })!;
    const req = { model: "fixture-model", identity: { tenantId, agentId },
      messages: [{ role: "user" as const, content: "Private plan with literal $(text)" }] };
    const signal = new AbortController().signal;
    await assert.rejects(runtime.execute({ ...req, identity: { tenantId, agentId: randomUUID() } }, signal), { status: 403 });
    assert.equal(calls.length, 0);
    assert.deepEqual(await runtime.execute(req, signal), { text: '{"rationale":"verified plan"}', actualModel: null });
    await assert.rejects(runtime.execute(req, signal), { message: "Hermes provider rejected the credential", status: 401 });
    assert.deepEqual(calls.map(({ method }) => method), ["POST", "POST", "DELETE", "POST", "POST", "DELETE"]);
    assert.equal(calls[1]?.body.agentSecret, "OPENROUTER_API_KEY");
    assert.equal(calls[1]?.body.secrets, undefined);
    assert.doesNotMatch(JSON.stringify(calls[1]?.body.argv), /Private plan/);
    assert.match(JSON.stringify(calls[1]?.body.env), /Private plan with literal/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
