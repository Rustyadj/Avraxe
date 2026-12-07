import { readFileSync } from "node:fs";
import { Broker } from "./broker.ts";
import { Docker } from "./docker.ts";
import { denyList, EgressProxy } from "./egress.ts";
import { limitsFor, loadPolicy, type Policy } from "./policy.ts";

/**
 *   node src/sandbox/main.ts broker   the sandbox broker (needs the Docker socket)
 *   node src/sandbox/main.ts egress   the egress proxy (no Docker access)
 */
const log = (level: string) => (message: string, fields?: Record<string, unknown>) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), message, ...fields }));

function secret(name: string, required: boolean): string | null {
  const file = process.env[`${name}_FILE`];
  const value = (file ? readFileSync(file, "utf8") : process.env[name] ?? "").trim();
  if (!value && required) throw new Error(`Set ${name} or ${name}_FILE`);
  return value || null;
}

function stopOn(fn: () => Promise<void>) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      log("info")("shutting down", { signal });
      fn().then(() => process.exit(0), () => process.exit(1));
    });
  }
}

/** The sandbox policy, re-read on SIGHUP; an invalid file keeps the previous policy. */
function livePolicy(): () => Policy {
  const policyFile = process.env.AVRAXE_SANDBOX_POLICY_FILE || undefined;
  let policy: Policy = loadPolicy(policyFile);
  process.on("SIGHUP", () => {
    try {
      policy = loadPolicy(policyFile);
      log("info")("policy reloaded", { tenants: Object.keys(policy.tenants).length });
    } catch (error) {
      log("error")("policy reload rejected; keeping the previous policy", { error: String(error) });
    }
  });
  return () => policy;
}

async function broker() {
  const token = secret("AVRAXE_SANDBOX_TOKEN", true)!;
  if (token.length < 32) throw new Error("AVRAXE_SANDBOX_TOKEN must be at least 32 characters");
  const policy = livePolicy();
  const egressKey = secret("AVRAXE_EGRESS_KEY", false);
  const sandboxUser = process.env.AVRAXE_SANDBOX_USER ?? "10002:10002";
  if (!/^[1-9]\d*:[1-9]\d*$/.test(sandboxUser)) throw new Error("AVRAXE_SANDBOX_USER must be a non-root uid:gid");
  const b = new Broker({
    docker: new Docker({ socketPath: process.env.DOCKER_SOCKET ?? "/var/run/docker.sock" }),
    token,
    project: process.env.AVRAXE_SANDBOX_PROJECT ?? "avraxe",
    policy,
    sandboxUser,
    runtime: process.env.AVRAXE_SANDBOX_RUNTIME?.trim() || null,
    egressVolume: process.env.AVRAXE_SANDBOX_EGRESS_VOLUME?.trim() || null,
    egressKey: egressKey ? Buffer.from(egressKey, "utf8") : null,
    secretsDir: process.env.AVRAXE_SANDBOX_SECRETS_DIR?.trim() || null,
    auditDir: process.env.AVRAXE_SANDBOX_AUDIT_DIR?.trim() || null,
    auditRetentionDays: Number(process.env.AVRAXE_SANDBOX_AUDIT_DAYS ?? 90),
    log: log("info"),
  });
  const recovered = await b.recover();
  b.startReaper();
  const port = Number(process.env.AVRAXE_SANDBOX_PORT ?? 8700);
  // Inside Compose the broker must accept the app on its private network; a broker run on
  // the host for tests sets AVRAXE_SANDBOX_HOST=127.0.0.1 so it is never reachable from outside.
  const host = process.env.AVRAXE_SANDBOX_HOST?.trim() || "0.0.0.0";
  const server = b.server();
  server.listen(port, host, async () => log("info")("sandbox broker listening", { host, port, ...recovered, health: await b.health() }));
  // Sandboxes outlive the broker: a restart adopts them instead of killing work in progress.
  stopOn(async () => {
    b.stopReaper();
    await new Promise<void>((r) => server.close(() => r()));
  });
}

async function egress() {
  const key = secret("AVRAXE_EGRESS_KEY", true)!;
  const ports = (process.env.AVRAXE_EGRESS_PORTS ?? "80,443").split(",").map((p) => Number(p.trim()));
  if (!ports.every((p) => Number.isInteger(p) && p > 0 && p < 65536)) throw new Error("AVRAXE_EGRESS_PORTS must list ports");
  const policy = livePolicy();
  const proxy = new EgressProxy({
    // Credentials from before v2 carry no tenant; they keep the unrestricted host list until their sessions end.
    allowedHosts: (tenant) => (tenant ? limitsFor(policy(), tenant).egressAllow : ["*"]),
    key: Buffer.from(key, "utf8"),
    ports,
    deny: denyList((process.env.AVRAXE_EGRESS_DENY ?? "").split(",")),
    auditDir: process.env.AVRAXE_SANDBOX_AUDIT_DIR?.trim() || null,
    log: log("info"),
  });
  const path = process.env.AVRAXE_EGRESS_SOCKET ?? "/run/egress/proxy.sock";
  const server = await proxy.listenUnix(path);
  log("info")("egress proxy listening", { socket: path, ports });
  stopOn(async () => { await new Promise<void>((r) => server.close(() => r())); });
}

const role = process.argv[2];
(role === "broker" ? broker() : role === "egress" ? egress() : Promise.reject(new Error("usage: main.ts broker|egress")))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
