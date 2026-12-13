import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function invokeNative(client: string, token: string, names: string[], prompt: string, writes: string[], origin: string, cli: string, model?: string | null) {
  if (client !== "codex" && client !== "claude") throw new Error("Unsupported native planner provider");
  const fixtures = await mkdtemp(join(tmpdir(), "avraxe-native-agent-"));
  try {
    const vars = { AVRAXE_API_URL: origin, AVRAXE_AGENT_TOKEN: token, AVRAXE_PLANNING_CLIENT: client };
    const configPath = join(fixtures, `mcp-${client}.json`);
    if (client === "claude") {
      await writeFile(configPath, JSON.stringify({ mcpServers: { avraxe: {
        command: process.execPath, args: ["--experimental-strip-types", cli, "operator-mcp"], env: vars,
      } } }), { mode: 0o600 });
    }
    const modelArgs = model ? ["--model", model] : [];
    const args = client === "claude" ? [
      "--print", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", configPath,
      "--tools", "", "--permission-mode", "dontAsk", "--allowedTools", names.map((name) => "mcp__avraxe__" + name).join(","),
      "--output-format", "json", "--max-turns", "8", ...modelArgs, "--", prompt,
    ] : [
      "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only", "--json",
      "-c", "features.shell_tool=false", "-c", 'web_search="disabled"',
      "-c", `mcp_servers.avraxe.command=${JSON.stringify(process.execPath)}`,
      "-c", `mcp_servers.avraxe.args=${JSON.stringify(["--experimental-strip-types", cli, "operator-mcp"])}`,
      "-c", `mcp_servers.avraxe.env_vars=${JSON.stringify(Object.keys(vars))}`,
      "-c", `mcp_servers.avraxe.enabled_tools=${JSON.stringify(names)}`,
      ...writes.flatMap((tool) => ["-c", `mcp_servers.avraxe.tools.${tool}.approval_mode="approve"`]),
      "-c", "mcp_servers.avraxe.required=true", ...modelArgs, "--", prompt,
    ];
    const start = performance.now();
    const child = spawn(client, args, { cwd: fixtures, env: { ...process.env, ...vars }, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    let force: NodeJS.Timeout | undefined;
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      force = setTimeout(() => child.kill("SIGKILL"), 3000);
    }, 90000);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (buffer: Buffer) => { if (stdout.length < 1_000_000) stdout += buffer; });
    child.stderr.on("data", (buffer: Buffer) => { if (stderr.length < 100_000) stderr += buffer; });
    let status: number | null = null;
    let launchError: string | null = null;
    try { [status] = await once(child, "close") as [number | null]; }
    catch (error) { launchError = error instanceof Error && "code" in error ? String(error.code) : "SPAWN_FAILED"; }
    finally { clearTimeout(deadline); clearTimeout(force); }

    let usage: unknown = null;
    let costUsd: number | null = null;
    let toolsObserved: string[] = [];
    const toolErrors: string[] = [];
    let providerDeclined = false;
    try {
      if (client === "claude") {
        const data = JSON.parse(stdout);
        providerDeclined = data.stop_reason === "refusal" || data.stop_reason === "content_filter";
        usage = data.usage ?? null;
        costUsd = Number.isFinite(data.total_cost_usd) ? data.total_cost_usd : null;
      } else {
        const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
        providerDeclined = events.some((event) => event.type === "turn.failed" &&
          ["content_filter", "content_policy_violation"].includes(event.error?.code));
        usage = events.findLast((event) => event.type === "turn.completed")?.usage ?? null;
        toolsObserved = events.flatMap((event) => event.type === "item.completed" && event.item?.type === "mcp_tool_call" &&
          event.item.server === "avraxe" ? [String(event.item.tool)] : []);
        for (const event of events) {
          if (event.type !== "item.completed" || event.item?.type !== "mcp_tool_call" || event.item.server !== "avraxe") continue;
          for (const content of event.item.result?.content ?? []) {
            if (typeof content.text !== "string") continue;
            try {
              const value = JSON.parse(content.text);
              if (typeof value.code === "string" && /^[A-Z0-9_]{3,40}$/.test(value.code)) toolErrors.push(value.code);
            } catch { /* Tool result text is untrusted. Only retain a stable code. */ }
          }
          if (event.item.status === "failed" || event.item.error) toolErrors.push("MCP_CALL_FAILED");
        }
      }
    } catch { /* The kernel state is authoritative even if the native client emitted malformed telemetry. */ }
    return { client, requestedModel: model ?? null, status, elapsedMs: Math.round(performance.now() - start), usage, reportedCostUsd: costUsd,
      toolsObserved, toolErrors,
      blocker: providerDeclined ? "PROVIDER_REFUSAL" : launchError === "ENOENT" ? "CLIENT_UNAVAILABLE" :
        timedOut ? "CLIENT_TIMEOUT" : status === 0 ? null : /auth|login|oauth/i.test(stderr) ? "CLIENT_AUTH_FAILURE" :
        /permission|denied/i.test(stderr) ? "CLIENT_PERMISSION_FAILURE" : "CLIENT_EXECUTION_FAILURE",
    };
  } finally {
    await rm(fixtures, { recursive: true, force: true });
  }
}
