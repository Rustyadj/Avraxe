/** Synchronize owner-reviewed knowledge with a local Git checkout. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [command, agent, project, revision = "HEAD"] = process.argv.slice(2);
if ((command !== "export" && command !== "record" && command !== "import") || !agent || !project) {
  throw new Error("Usage: sync-knowledge.ts export|record|import AGENT_UUID PROJECT [REVISION]");
}
if (!/^[a-f0-9-]{36}$/i.test(agent) || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(project)) throw new Error("Invalid agent or project");
const url = new URL(process.env.AVRAXE_API_URL ?? "http://127.0.0.1:3100");
const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
if ((!local && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
  throw new Error("Set a loopback or HTTPS Avraxe origin");
}
const tokenFile = process.env.AVRAXE_TOKEN_FILE;
if (!tokenFile) throw new Error("Set AVRAXE_TOKEN_FILE to an owner credential file");
const rawToken = readFileSync(tokenFile, "utf8").trim();
const token = rawToken.startsWith("{") ? JSON.parse(rawToken).token : rawToken;
if (typeof token !== "string" || !/^avx_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid owner credential");
const root = "/api/agents/" + agent + "/knowledge/";
async function api(path: string, input?: object) {
  const response = await fetch(new URL(root + path, url), { redirect: "error", signal: AbortSignal.timeout(10000),
    method: input ? "POST" : "GET", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: input ? JSON.stringify(input) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(String(data.error ?? "Knowledge request failed"));
  return data;
}

if (command === "export") {
  const projection = await api("projection?project=" + encodeURIComponent(project));
  process.stdout.write(projection.content);
} else {
  const commit = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", revision + "^{commit}"], { encoding: "utf8" }).trim();
  const path = command === "import" ? ".avraxe/knowledge.md" : "AGENTS.md";
  const bytes = execFileSync("git", ["show", commit + ":" + path], { maxBuffer: 65536 });
  const result = await api(command === "import" ? "imports" : "revisions",
    { project, revision: commit, digest: createHash("sha256").update(bytes).digest("hex"),
      file: { path, content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) } });
  console.log(JSON.stringify(result));
}
