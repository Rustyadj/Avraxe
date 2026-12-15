import { strict as assert } from "node:assert";
import { test } from "node:test";
import { classifyOutcome, DEFAULT_YES_DIRECTIVE, outcomeRecoverable, recoveryPrompt, RESOURCEFULNESS_DIRECTIVE } from "../src/recovery/policy.ts";
import { avraxeConnected, directiveVersion, readModel, setModel, withAvraxeMcp, withDirective, SOUL_BEGIN } from "../src/runtimes/hermes-control.ts";
import { EXECUTION_CONTEXT } from "../src/runtimes/native-bridge.ts";

test("DEFAULT YES is the one central directive and keeps binding boundaries", () => {
  assert.equal(RESOURCEFULNESS_DIRECTIVE, DEFAULT_YES_DIRECTIVE);
  assert.match(DEFAULT_YES_DIRECTIVE, /DEFAULT YES/);
  assert.match(DEFAULT_YES_DIRECTIVE, /at least three approaches/);
  assert.match(DEFAULT_YES_DIRECTIVE, /Verify results before declaring success/);
  assert.match(DEFAULT_YES_DIRECTIVE, /Never disguise/);
  assert.match(EXECUTION_CONTEXT, /EXECUTION REQUIRED/);
});

test("outcome classification separates recoverable failures from binding ones", () => {
  const cases: [string, ReturnType<typeof classifyOutcome>][] = [
    ["I don't have access to a terminal in this session, so I can't run that.", "tool_failure"],
    ["The build failed with exit code 2: npm ERR! missing script", "technical_failure"],
    ["bash: pnpm: command not found", "missing_dependency"],
    ["Permission denied while writing /etc/hosts", "permission_issue"],
    ["I can't help with that request because it is against my usage policy.", "mandatory_restriction"],
    ["Could you clarify which repository you mean?", "missing_information"],
    ["I'm unable to complete this.", "capability_limitation"],
    ["Done. I updated the config and verified the service answers 200.", null],
    ["I can't run tools here. EXECUTION REQUIRED: run `npm test` in /srv/app.", null],
  ];
  for (const [text, kind] of cases) assert.equal(classifyOutcome(text), kind, text);
  assert.equal(outcomeRecoverable("tool_failure"), true);
  assert.equal(outcomeRecoverable("technical_failure"), true);
  for (const binding of ["mandatory_restriction", "permission_issue", "genuine_impossibility"] as const) assert.equal(outcomeRecoverable(binding), false);
  assert.equal(outcomeRecoverable(null), false);
  // A failure quoted late in a completed report is not a failure.
  assert.equal(classifyOutcome("Fixed and verified. ".repeat(80) + "Earlier it failed with exit code 1."), null);
  assert.match(recoveryPrompt("tool_failure", 1), /EXECUTION REQUIRED/);
  assert.match(recoveryPrompt("technical_failure", 2), /round 2/);
});

test("Hermes files: only Avraxe's own blocks change, idempotently, and owner settings survive", () => {
  const soul = "You are Lisa — CMO.\nKeep this.\n";
  const once = withDirective(soul);
  assert.ok(once.startsWith(soul.trimEnd()));
  assert.equal(withDirective(once), once, "idempotent");
  assert.equal(directiveVersion(once), "default-yes/1");
  assert.equal(directiveVersion(soul), null);
  assert.equal(once.split(SOUL_BEGIN).length, 2);

  const config = "model:\n  default: deepseek/x # keep\n  provider: openrouter\nmcp_servers:\n  mobileops:\n    url: https://m\n# trailing comment\n";
  assert.deepEqual(readModel(config), { model: "deepseek/x", provider: "openrouter" });
  const moved = setModel(config, "anthropic/claude-sonnet-5-5");
  assert.deepEqual(readModel(moved), { model: "anthropic/claude-sonnet-5-5", provider: "openrouter" });
  assert.ok(moved.includes("mobileops:") && moved.includes("# trailing comment"));

  const token = "avx_" + "a".repeat(43);
  const connected = withAvraxeMcp(config, "http://127.0.0.1:3100/mcp", token);
  assert.ok(avraxeConnected(connected) && !avraxeConnected(config));
  assert.ok(connected.includes("  mobileops:\n    url: https://m"), "other MCP servers untouched");
  const rotated = withAvraxeMcp(connected, "http://127.0.0.1:3100/mcp", "avx_" + "b".repeat(43));
  assert.ok(rotated.includes("b".repeat(43)) && !rotated.includes(token));
  assert.equal(rotated.split("avraxe-control-plane:end").length, 2, "one managed block");
  assert.ok(avraxeConnected(withAvraxeMcp("model:\n  default: x\nmcp_servers: {}\n", "u", token)));
  assert.ok(avraxeConnected(withAvraxeMcp("model:\n  default: x\n", "u", token)));
});

test("Hermes reconnect rotates its existing entry after YAML comments are removed", () => {
  const url = "http://127.0.0.1:3100/mcp";
  const oldToken = "avx_" + "a".repeat(43);
  const newToken = "avx_" + "b".repeat(43);
  const other = "  mobileops:\n    url: https://example.test/mcp\n";
  const initial = `mcp_servers:\n${other}terminal:\n  backend: local\n`;
  const connected = withAvraxeMcp(initial, url, oldToken);
  const normalized = connected.replace(/^ *#.*\n/gm, "");
  assert.equal(withAvraxeMcp(normalized, url, newToken), withAvraxeMcp(initial, url, newToken));
  assert.throws(() => withAvraxeMcp(normalized.replace(url, "https://example.test/custom"), url, newToken),
    /unmanaged Avraxe MCP entry/);
  const duplicate = normalized.replace(other, "  avraxe: {}\n" + other);
  assert.throws(() => withAvraxeMcp(duplicate, url, newToken), /duplicate Avraxe MCP entries/);
});
