import { nativeBridgeFromEnv } from "./runtimes/native-bridge.ts";
import { hostOpsFromEnv } from "./execution/host-execution.ts";
import { voiceFromEnv } from "./communications/voice.ts";
import { telnyxFromEnv } from "./communications/telnyx.ts";
import { loadConfig } from "./config.ts";
import { createPool } from "./db/pool.ts";
import { migrate } from "./db/migrate.ts";
import { bootstrapTenant, recoverOwner } from "./identity/principals.ts";
import { createApp } from "./http/app.ts";
import { Worker } from "./execution/worker.ts";
import { RuntimeRegistry } from "./runtimes/runtime.ts";
import { containerWorkstations } from "./workstations/workstations.ts";
import { kaliAssessments } from "./security/engagements.ts";
import { sandboxClientFromEnv } from "./sandbox/client.ts";
import { hermesRuntimeFromEnv } from "./runtimes/hermes.ts";
import { openAiCompatibleRuntime } from "./runtimes/openai-compatible.ts";
import { createCapabilityRegistry } from "./operations/capabilities.ts";
import { workspaceOptions } from "./operations/workspace.ts";
import { openAiCompatibleEmbedder } from "./memory/embeddings.ts";
import { providerRuntime, providersFromEnv } from "./runtimes/providers.ts";
import { ModelSwitchingEmbedder, activateEmbeddingModel, embeddingCoverage, embeddingStorage, rollbackEmbeddingModel } from "./memory/embedding-versions.ts";
import { ensureVectorIndex } from "./memory/retrieval.ts";

const USAGE = `Usage: avraxe <command>
  migrate                                   apply pending database migrations
  embeddings status|activate <model>|rollback  versioned embedding model migration (migration 021)
  bootstrap --tenant <name> --owner <name>  create a tenant and print its owner token once
  recover-owner --tenant <uuid> [--revoke-existing]
                                            break-glass: print a new owner token once
  serve                                     run the HTTP API and console
  worker                                    run the durable task worker
  operator-mcp                              serve the agent-bound operator tools over stdio
  operator-agent --provider <codex|claude>  launch assigned objective planners over agent-bound MCP
  native-bridge                             (host) run Claude Code, Codex and Hermes agents for the kernel
  host-ops                                  (host, root) owner shell, full-tool agents, ICFOps and ICFScope for the ChatGPT gateway`;

function flag(args: string[], name: string): string {
  const i = args.indexOf(`--${name}`);
  const value = i >= 0 ? args[i + 1] : undefined;
  if (!value) throw new Error(`Missing --${name}\n\n${USAGE}`);
  return value;
}

const log = (level: string) => (message: string, fields?: Record<string, unknown>) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), message, ...fields }));

function onShutdown(fn: () => Promise<void>) {
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      log("info")("shutting down", { signal });
      fn().then(
        () => process.exit(0),
        (error) => {
          log("error")("shutdown failed", { error: String(error) });
          process.exit(1);
        },
      );
    });
  }
}

async function main(argv: string[]) {
  const [command, ...args] = argv;
  if (!command || command === "--help") return console.log(USAGE);
  if (command === "operator-mcp") {
    const { serveOperatorMcp } = await import("./integrations/operator-mcp.ts");
    return serveOperatorMcp();
  }
  if (command === "native-bridge") {
    const { serveNativeBridge } = await import("./runtimes/native-bridge.ts");
    return serveNativeBridge();
  }
  if (command === "host-ops") {
    const { serveHostOps } = await import("./runtimes/host-ops.ts");
    return serveHostOps();
  }
  if (command === "operator-agent") {
    const { serveNativeAgent } = await import("./integrations/native-command.ts");
    return serveNativeAgent(flag(args, "provider"), args.includes("--once"));
  }
  const config = loadConfig();
  const db = createPool(config.databaseUrl);
  const registry = new RuntimeRegistry();
  // Named providers (AVRAXE_MODEL_PROVIDERS_FILE) route "<provider>/<model>"; other models keep using AVRAXE_MODEL_URL.
  const modelProviders = providersFromEnv(process.env);
  const legacyRuntime = config.model ? openAiCompatibleRuntime(config.model) : null;
  if (modelProviders) registry.register(providerRuntime(modelProviders, legacyRuntime, process.env.AVRAXE_MODEL?.trim() || null));
  else if (legacyRuntime) registry.register(legacyRuntime);
  if (command === "worker" || command === "serve") {
    // Host programs (Claude Code, Codex, Hermes agents) reached through the native bridge.
    for (const native of nativeBridgeFromEnv(process.env)) registry.register(native);
    const hermes = hermesRuntimeFromEnv(process.env);
    if (hermes) registry.register(hermes);
  }
  const capabilities = createCapabilityRegistry({
    healthTargets: process.env.AVRAXE_HEALTH_TARGETS,
    researchCollections: process.env.AVRAXE_RESEARCH_COLLECTIONS,
    repositoryCollections: process.env.AVRAXE_REPOSITORY_COLLECTIONS,
    githubSearchGrants: process.env.AVRAXE_GITHUB_SEARCH_AGENT_GRANTS,
    browserPages: process.env.AVRAXE_BROWSER_PAGE_GRANTS,
    workspace: workspaceOptions(process.env),
  });
  const primaryEmbedder = config.embedding ? openAiCompatibleEmbedder(config.embedding) : null;
  // With a second model configured, the active one is chosen by the database (migration 021).
  const embedder = primaryEmbedder && config.nextEmbedding
    ? new ModelSwitchingEmbedder(primaryEmbedder, [openAiCompatibleEmbedder(config.nextEmbedding)])
    : primaryEmbedder;
  if (embedder instanceof ModelSwitchingEmbedder) {
    // Before migration 021 is applied (the migrate command itself) the primary model stays active.
    await embedder.refresh(db).catch((error: { code?: string }) => { if (error.code !== "42P01") throw error; });
  }

  switch (command) {
    case "embeddings": {
      // embeddings status | activate <model> | rollback
      const sub = args[0] ?? "status";
      const models = [config.embedding?.model, config.nextEmbedding?.model].filter(Boolean) as string[];
      const configured = embedder instanceof ModelSwitchingEmbedder ? [embedder.model, ...embedder.inactive.map((e) => e.model)]
        : embedder ? [embedder.model] : [];
      if (sub === "status") {
        const coverage = [];
        for (const model of configured) coverage.push(await embeddingCoverage(db, model));
        console.log(JSON.stringify({ active: embedder?.model ?? null, configured: models, coverage, storage: await embeddingStorage(db) }, null, 2));
      } else if (sub === "activate" || sub === "rollback") {
        const actor = process.env.AVRAXE_OPERATOR ?? "operator-cli";
        let result;
        if (sub === "activate") {
          const model = args[1];
          if (!model || !configured.includes(model)) throw new Error(`activate needs one of the configured models: ${configured.join(", ")}`);
          result = await activateEmbeddingModel(db, model, actor);
        } else {
          result = await rollbackEmbeddingModel(db, actor);
        }
        log("info")("embedding model activated", result);
        // The approximate index is per model; build it now so recall does not run exact scans.
        if (result.dimensions > 0 && result.dimensions <= 2000) await ensureVectorIndex(db, result.model, result.dimensions);
        console.log(JSON.stringify(result, null, 2));
      } else {
        throw new Error("usage: embeddings status | activate <model> | rollback");
      }
      return db.end();
    }
    case "migrate": {
      const ran = await migrate(db);
      log("info")("migrations applied", { ran });
      return db.end();
    }
    case "bootstrap": {
      const result = await bootstrapTenant(db, { tenantName: flag(args, "tenant"), ownerName: flag(args, "owner") });
      // Printed once; only its hash is stored.
      console.log(JSON.stringify(result, null, 2));
      return db.end();
    }
    case "recover-owner": {
      const result = await recoverOwner(db, { tenantId: flag(args, "tenant"), revokeExisting: args.includes("--revoke-existing") });
      log("warn")("owner token issued by break-glass recovery", { tenantId: result.tenantId, principalId: result.principalId, revokedTokens: result.revokedTokens });
      console.log(JSON.stringify(result, null, 2));
      return db.end();
    }
    case "serve": {
      let draining = false;
      const broker = sandboxClientFromEnv();
      const server = createApp({ db, registry, capabilities, embedder, modelProviders: modelProviders ?? undefined, workstations: broker ? containerWorkstations(broker) : undefined, assessments: broker ? kaliAssessments(broker) : undefined, telnyx: telnyxFromEnv(process.env), voice: voiceFromEnv(process.env), vectorMaxDistance: config.vectorMaxDistance,
        retrievalProfile: config.retrievalProfile, chatWaitMs: config.chatWaitMs, log: log("info"), isDraining: () => draining,
        bridgeHealthUrl: process.env.AVRAXE_NATIVE_BRIDGE_URL ? new URL("/healthz", process.env.AVRAXE_NATIVE_BRIDGE_URL).toString() : null,
        hostOps: hostOpsFromEnv(process.env), selfApiUrl: `http://127.0.0.1:${config.port}` });
      server.headersTimeout = 30_000;
      server.requestTimeout = config.chatWaitMs + 30_000;
      if (embedder instanceof ModelSwitchingEmbedder) {
        const refresh = setInterval(() => void embedder.refresh(db).catch((e) => log("warn")("embedding model refresh failed", { error: String(e) })), 10_000);
        refresh.unref();
      }
      server.listen(config.port, config.host, () => log("info")("listening", { host: config.host, port: config.port, runtimes: registry.get("openai-compatible") ? ["openai-compatible"] : [], modelProviders: modelProviders?.map((p) => p.id) ?? [], semanticRecall: Boolean(embedder) }));
      onShutdown(async () => {
        // Report not-ready and keep serving for AVRAXE_DRAIN_MS, so a load balancer's health
        // check takes this replica out of rotation before it stops accepting connections.
        draining = true;
        const drainMs = Math.min(Math.max(Number(process.env.AVRAXE_DRAIN_MS ?? 0) || 0, 0), 60_000);
        if (drainMs > 0) await new Promise((r) => setTimeout(r, drainMs));
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await db.end();
      });
      return;
    }
    case "worker": {
      const worker = new Worker({
        db,
        registry,
        capabilities,
        embedder,
        maxVectorDistance: config.vectorMaxDistance,
        retrievalProfile: config.retrievalProfile,
        contextTokenBudget: config.contextTokenBudget,
        workerId: config.worker.id,
        concurrency: config.worker.concurrency,
        leaseMs: config.worker.leaseMs,
        hostOps: hostOpsFromEnv(process.env),
        log: log("info"),
      });
      await worker.start();
      log("info")("worker started", { workerId: config.worker.id });
      onShutdown(async () => {
        await worker.stop(Number(process.env.AVRAXE_SHUTDOWN_GRACE_MS ?? 90_000));
        await db.end();
      });
      return;
    }
    default:
      throw new Error(`Unknown command ${command}\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
