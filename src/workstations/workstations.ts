import type { ServerResponse } from "node:http";
import { getAgent } from "../agents/agents.ts";
import type { Db, Queryable } from "../db/pool.ts";
import { AppError, badRequest, conflict, notFound } from "../errors.ts";
import { emit } from "../events/outbox.ts";
import { requirePermission, requireTenantWide, type Principal } from "../identity/principals.ts";
import { SandboxError, type SandboxClient, type SandboxSession, type StreamEvent } from "../sandbox/client.ts";
import { text, uuid } from "../validate.ts";
import { setTimeout as delay } from "node:timers/promises";

type Profile = "shell" | "browser" | "agents";
export type Workstation = { provider: string; profile: Profile; workspace: string; verified_at: Date };
type Scope = { tenantId: string; agentId: string; profile: Profile; workspace: string };
type Point = { x: number; y: number };
type DesktopAction = { kind: "frame" } | ({ sessionId: string } & (
  ({ kind: "click"; button: number } & Point) | { kind: "drag"; start: Point; end: Point } |
  { kind: "key"; key: string } | { kind: "text"; value: string }
));
type DesktopFrame = { frame: string; width: number; height: number; sessionId: string };
const desktopProgram = "/usr/local/bin/workstation-desktop";
const desktopProcess = "workstation-desktop";

/** A VM implementation must provide the same scoped session and cancellation contract. */
export interface WorkstationProvider {
  readonly id: string;
  open(scope: Scope): Promise<SandboxSession>;
  close(tenant: string, session: string): Promise<unknown>;
  probe(scope: Scope, session: string): Promise<void>;
  run(scope: Scope, session: string, command: string, output: (event: StreamEvent) => void, signal: AbortSignal): Promise<{ exitCode: number | null }>;
  desktop?(scope: Scope, action: DesktopAction): Promise<DesktopFrame | null>;
}

async function desktop(broker: SandboxClient, scope: Scope, action: DesktopAction) {
  const { tenantId } = scope;
  const session = action.kind === "frame" ? await broker.openSession({ ...scope, network: "none", purpose: "desktop", ttlSeconds: 1800, reuse: true })
    : await broker.getSession(tenantId, action.sessionId);
  if (!sameScope(session, scope) || session.purpose !== "desktop") throw conflict("Refresh the graphical session before sending input");
  if (Date.parse(session.expiresAt) <= Date.now()) throw conflict("The graphical session expired");
  const processes = await broker.listProcesses(tenantId, session.sessionId);
  const existing = processes.processes.find(({ name }) => name === desktopProcess);
  // Only a frame request starts a desktop. An input after expiration must be
  // preceded by a fresh frame, so input never lands on a different display.
  let started = false;
  if (existing?.state !== "running") {
    if (action.kind !== "frame") throw conflict("Open the desktop before sending input");
    if (existing) await broker.stopProcess(tenantId, session.sessionId, desktopProcess, true);
    await broker.startProcess(tenantId, session.sessionId, { name: desktopProcess, argv: [desktopProgram, "start"], restart: "never" });
    started = true;
  }
  const move = ({ x, y }: Point) => ["mousemove", String(x), String(y)];
  let args: string[];
  switch (action.kind) {
    case "click": args = ["input", ...move(action), "click", String(action.button)]; break;
    case "drag": args = ["input", ...move(action.start), "mousedown", "1", "sleep", "0.05", ...move(action.end),
      "sleep", "0.05", "mouseup", "1"]; break;
    case "key": args = ["input", "key", "--clearmodifiers", action.key]; break;
    default: args = [action.kind];
  }
  const request = { argv: [desktopProgram, ...args], timeoutMs: 4500, maxOutputBytes: 512 * 1024,
    env: action.kind === "text" ? { AVRAXE_DESKTOP_TEXT: action.value } : undefined };
  for (let attempt = 0; attempt < (started ? 20 : 1); attempt++) {
    const outcome = await broker.exec(tenantId, session.sessionId, request);
    if (outcome.exitCode === 0 && !outcome.timedOut && !outcome.terminated && !outcome.stdoutTruncated) {
      if (action.kind !== "frame") return null;
      if (/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(outcome.stdout)) {
        return { frame: outcome.stdout, width: 1024, height: 768, sessionId: session.sessionId };
      }
      break;
    }
    if (outcome.terminated) break;
    if (started) await delay(100);
  }
  throw new AppError(503, "DESKTOP_UNAVAILABLE", "The graphical workstation could not complete the request");
}

export function containerWorkstations(broker: SandboxClient): WorkstationProvider {
  return {
    id: "container",
    open: (scope) => broker.openSession({ ...scope, network: "none", ttlSeconds: 120, reuse: false }),
    close: (tenant, session) => broker.closeSession(tenant, session),
    async probe({ tenantId }, session) {
      const result = await broker.exec(tenantId, session, { argv: ["pwd"], timeoutMs: 10000, maxOutputBytes: 1024 });
      if (result.exitCode !== 0 || result.stdout.trim() !== "/workspace") throw new AppError(502, "WORKSPACE_UNVERIFIED", "The broker did not verify the workspace");
    },
    run: ({ tenantId }, session, command, output, signal) => broker.execStream(tenantId, session, {
      argv: ["bash", "-c", 'exec bash -c "$AVRAXE_CONSOLE_COMMAND"'],
      env: { AVRAXE_CONSOLE_COMMAND: command }, timeoutMs: 45000, maxOutputBytes: 65536,
    }, output, signal),
    desktop: (scope, action) => desktop(broker, scope, action),
  };
}

function providerFor(provider: WorkstationProvider | undefined, expected: string) {
  if (!provider || provider.id !== expected) throw new AppError(503, "WORKSTATION_PROVIDER_UNAVAILABLE", "The selected workstation provider is unavailable");
  return provider;
}

function sameScope(session: SandboxSession, scope: Scope) {
  return session.tenantId === scope.tenantId && session.agentId === scope.agentId && session.workspace === scope.workspace &&
    session.profile === scope.profile && session.network === "none";
}

async function open(provider: WorkstationProvider, scope: Scope) {
  try {
    const session = await provider.open(scope);
    if (!sameScope(session, scope)) {
      throw new AppError(502, "WORKSPACE_SCOPE_MISMATCH", "The broker did not confirm the requested scope");
    }
    return session;
  } catch (error) {
    if (error instanceof SandboxError) throw new AppError(error.status >= 400 ? error.status : 503, error.code, "The workstation broker rejected or could not reserve the session");
    throw error;
  }
}

function desktopPoint(value: unknown): Point {
  if (typeof value !== "object" || !value) throw badRequest("Invalid desktop coordinates");
  const { x, y } = value as Partial<Point>;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 0 || x >= 1024 ||
      typeof y !== "number" || !Number.isInteger(y) || y < 0 || y >= 768) throw badRequest("Invalid desktop coordinates");
  return { x, y };
}

function desktopAction(body?: Record<string, unknown>): DesktopAction {
  if (!body) return { kind: "frame" };
  const { kind, button, key, value } = body;
  const sessionId = uuid(body.sessionId, "Desktop session");
  if (kind === "click" && typeof button === "number" && [1, 2, 3, 4, 5].includes(button)) {
    return { kind, ...desktopPoint(body), button, sessionId };
  }
  if (kind === "drag") return { kind, start: desktopPoint(body.start), end: desktopPoint(body.end), sessionId };
  if (kind === "key" && typeof key === "string" &&
      /^(?:(?:ctrl|alt|shift)\+){0,3}(?:[a-zA-Z0-9]|Return|BackSpace|Delete|Escape|Tab|Left|Right|Up|Down|Home|End|Prior|Next|Insert|space|F(?:[1-9]|1[0-2]))$/.test(key)) {
    return { kind, key, sessionId };
  }
  if (kind === "text" && typeof value === "string" && value.length > 0 && value.length <= 64 && !/\p{C}/u.test(value)) {
    return { kind, value, sessionId };
  }
  throw badRequest("Unsupported desktop input");
}

export async function operateDesktop(db: Db, principal: Principal, agentId: string, service?: WorkstationProvider, body?: Record<string, unknown>) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  const action = desktopAction(body);
  const { tenantId } = principal;
  const guard = await db.connect();
  const lock = `${tenantId}/${agentId}/desktop`;
  let held = false;
  try {
    held = (await guard.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held", [lock])).rows[0]!.held;
    if (!held) throw conflict("The graphical workstation is refreshing");
    if (!(await getAgent(guard, principal, agentId)).enabled) throw conflict("Agent is disabled");
    const ws = await getWorkstation(guard, principal, agentId);
    if (!ws || ws.profile !== "browser") throw notFound("Graphical workstation");
    const provider = providerFor(service, ws.provider);
    if (!provider.desktop) throw new AppError(503, "DESKTOP_UNAVAILABLE", "The workstation provider does not support a graphical session");
    return await provider.desktop({ tenantId, agentId, profile: ws.profile, workspace: ws.workspace }, action);
  } catch (error) {
    if (error instanceof SandboxError) throw new AppError(error.status >= 400 ? error.status : 503, error.code, "The broker could not complete the desktop request");
    throw error;
  } finally {
    const unlocked = !held || await guard.query<{ released: boolean }>(
      "SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released", [lock],
    ).then(({ rows }) => rows[0]?.released === true, () => false);
    guard.release(!unlocked);
  }
}

export async function getWorkstation(db: Queryable, principal: Principal, agentId: string): Promise<Workstation | null> {
  await getAgent(db, principal, agentId);
  return (await db.query<Workstation>(
    "SELECT provider,profile,workspace,verified_at FROM agent_workstations WHERE tenant_id=$1 AND agent_id=$2",
    [principal.tenantId, agentId])).rows[0] ?? null;
}

export async function provisionWorkstation(db: Db, principal: Principal, agentId: string, body: Record<string, unknown>, service?: WorkstationProvider) {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  if (!(await getAgent(db, principal, agentId)).enabled) throw conflict("Agent is disabled");
  const profile = body.profile ?? "shell";
  if (profile !== "shell" && profile !== "browser" && profile !== "agents") throw badRequest("Unknown sandbox profile");
  const provider = providerFor(service, text(body.provider ?? "container", "Provider", 30));
  const { tenantId } = principal;
  const workspace = "agent-" + agentId.replaceAll("-", "");
  const session = await open(provider, { tenantId, agentId, workspace, profile });
  try {
    await provider.probe({ tenantId, agentId, workspace, profile }, session.sessionId);
    const result = await db.query<Workstation>(`INSERT INTO agent_workstations (tenant_id,agent_id,provider,profile,workspace,verified_at)
      VALUES ($1,$2,$3,$4,$5,clock_timestamp()) ON CONFLICT (tenant_id,agent_id)
      DO UPDATE SET provider=excluded.provider,profile=excluded.profile,verified_at=excluded.verified_at
      RETURNING provider,profile,workspace,verified_at`, [tenantId, agentId, provider.id, profile, workspace]);
    await emit(db, tenantId, "workstation.verified", agentId, { agentId, provider: provider.id, profile });
    return result.rows[0]!;
  } finally {
    await provider.close(tenantId, session.sessionId).catch(() => {});
  }
}

/**
 * Run one command on an agent's own workstation, holding the per-agent terminal lock. Shared by the
 * console terminal (streamed) and the ChatGPT gateway (collected). Owner-level, tenant-wide only.
 * `started` runs once the lock is held and the session is open, before any output.
 */
export async function runOnWorkstation(db: Db, principal: Principal, agentId: string, commandValue: unknown,
  output: (event: Record<string, unknown> | StreamEvent) => void, signal: AbortSignal, service?: WorkstationProvider,
  started?: () => boolean): Promise<{ exitCode: number | null; completed: boolean }> {
  requirePermission(principal, "admin");
  requireTenantWide(principal);
  if (!(await getAgent(db, principal, agentId)).enabled) throw conflict("Agent is disabled");
  const ws = await getWorkstation(db, principal, agentId);
  if (!ws) throw notFound("Provisioned workstation");
  return execute(db, principal.tenantId, agentId, ws, text(commandValue, "Command", 2000), principal.principalId, output, signal, service, started);
}

/**
 * An agent running a command on its own computer during a task. The worker calls this only for a
 * task whose requester is still the tenant-wide owner; the agent never reaches another workspace.
 */
export async function runAsAgent(db: Db, task: { tenantId: string; agentId: string; taskId: string; requestedBy: string },
  command: string, signal: AbortSignal, service?: WorkstationProvider, limit = 12_000) {
  const ws = (await db.query<Workstation>("SELECT provider,profile,workspace,verified_at FROM agent_workstations WHERE tenant_id=$1 AND agent_id=$2",
    [task.tenantId, task.agentId])).rows[0];
  if (!ws) throw notFound("Provisioned workstation");
  const out = { stdout: "", stderr: "" };
  let truncated = false;
  let error: string | null = null;
  const result = await execute(db, task.tenantId, task.agentId, ws, command, `task:${task.taskId}`, (event) => {
    if (event.type === "output" && (event.stream === "stdout" || event.stream === "stderr")) {
      const data = String(event.data);
      const room = limit - out[event.stream].length;
      if (room < data.length) truncated = true;
      if (room > 0) out[event.stream] += data.slice(0, room);
    } else if (event.type === "error") error = String(event.error);
  }, signal, service);
  return { ...result, ...out, truncated, error };
}

async function execute(db: Db, tenantId: string, agentId: string, ws: Workstation, command: string, by: string,
  output: (event: Record<string, unknown> | StreamEvent) => void, signal: AbortSignal, service?: WorkstationProvider,
  started?: () => boolean): Promise<{ exitCode: number | null; completed: boolean }> {
  const provider = providerFor(service, ws.provider);
  const scope = { tenantId, agentId, profile: ws.profile, workspace: ws.workspace };
  const guard = await db.connect();
  const lock = `${tenantId}/${agentId}/terminal`;
  let held = false;
  let session: SandboxSession | undefined;
  try {
    held = (await guard.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held", [lock])).rows[0]!.held;
    if (!held) throw conflict("A terminal command is already running for this agent");
    session = await open(provider, scope);
    if (started && !started()) return { exitCode: null, completed: false };
    await emit(guard, tenantId, "workstation.command_started", agentId, { agentId, by });
    try {
      const outcome = await provider.run(scope, session.sessionId, command, output, signal);
      await emit(guard, tenantId, "workstation.command_finished", agentId, { agentId, exitCode: outcome.exitCode, by });
      return { exitCode: outcome.exitCode, completed: true };
    } catch (error) {
      if (!signal.aborted) output({ type: "error", error: "The workstation execution did not complete", code: error instanceof SandboxError ? error.code : "WORKSTATION_FAILED" });
      await emit(guard, tenantId, signal.aborted ? "workstation.command_cancelled" : "workstation.command_failed", agentId, { agentId, by });
      return { exitCode: null, completed: false };
    }
  } finally {
    if (session) await provider.close(tenantId, session.sessionId).catch(() => {});
    const unlocked = !held || await guard.query<{ released: boolean }>(
      "SELECT pg_advisory_unlock(hashtextextended($1,0)) AS released", [lock],
    ).then(({ rows }) => rows[0]?.released === true, () => false);
    guard.release(!unlocked);
  }
}

export async function streamTerminal(db: Db, principal: Principal, agentId: string, commandValue: unknown, res: ServerResponse, service?: WorkstationProvider) {
  const abort = new AbortController();
  const cancel = () => { if (!res.writableEnded) abort.abort(); };
  res.on("close", cancel);
  try {
    await runOnWorkstation(db, principal, agentId, commandValue, (event) => {
      if (!res.destroyed) res.write(JSON.stringify(event) + "\n");
    }, abort.signal, service, () => {
      if (res.destroyed) return false;
      res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "X-Accel-Buffering": "no" });
      res.flushHeaders();
      return true;
    });
  } finally {
    res.off("close", cancel);
    if (res.headersSent && !res.destroyed) res.end();
  }
}
