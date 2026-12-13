import { readFileSync } from "node:fs";

/**
 * Who may run what in a sandbox. Default-deny for everything that widens the
 * blast radius: no network, no tool credentials, shell profile only. The owner
 * grants more per tenant in the policy file; the broker re-reads it on SIGHUP.
 */
export type Network = "none" | "egress";

export interface Limits {
  profiles: string[];
  network: Network[];
  maxSessions: number;
  maxMemoryMb: number;
  maxCpus: number;
  maxPids: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
  maxFileBytes: number;
  maxWorkspaceMb: number;
  secrets: string[];
  /** Managed long-running processes (agentd) per workspace. */
  maxProcesses: number;
  /** Across all of the tenant's live sessions. */
  maxTotalMemoryMb: number;
  maxTotalCpus: number;
  /** Hosts an egress session may reach: "example.com", "*.example.com" (subdomains) or "*". */
  egressAllow: string[];
}

export interface Profile {
  image: string;
  description: string;
  shmMb: number;
}

export interface Policy {
  global: { maxSessions: number; idleTtlSeconds: number; maxTtlSeconds: number; sandboxCpuShares: number };
  profiles: Record<string, Profile>;
  default: Limits;
  /** Named bundles of limits; a tenant entry may start from one with "preset". */
  presets: Record<string, Partial<Limits>>;
  tenants: Record<string, Partial<Limits>>;
}

export const DEFAULT_POLICY: Policy = {
  // Docker CPU weight for sandboxes (services run at the default 1024): under contention,
  // agent workloads yield to the API, worker and database.
  global: { maxSessions: 16, idleTtlSeconds: 1800, maxTtlSeconds: 86_400, sandboxCpuShares: 512 },
  profiles: {
    shell: { image: "avraxe-sandbox-shell:1", description: "Debian with bash, coreutils, git, curl, jq, python3", shmMb: 64 },
    browser: { image: "avraxe-sandbox-browser:1", description: "Headless Chromium with Playwright for Node", shmMb: 512 },
    agents: { image: "avraxe-sandbox-agents:1", description: "Agent runtimes: Claude Code, OpenAI Codex and Hermes CLIs, Node, Python, git", shmMb: 256 },
    // Authorized security assessments only. Never granted by default: an owner adds "kali" to a
    // tenant's profiles, and assessment sessions run with egress bound to an engagement scope.
    kali: { image: "avraxe-sandbox-kali:1", description: "Kali Linux web assessment tools for authorized, scoped engagements", shmMb: 128 },
  },
  default: {
    profiles: ["shell"],
    network: ["none"],
    maxSessions: 4,
    maxMemoryMb: 1024,
    maxCpus: 1,
    maxPids: 256,
    maxTimeoutMs: 600_000,
    maxOutputBytes: 1_048_576,
    maxFileBytes: 10_485_760,
    maxWorkspaceMb: 2048,
    secrets: [],
    maxProcesses: 4,
    maxTotalMemoryMb: 2048,
    maxTotalCpus: 2,
    egressAllow: ["*"],
  },
  presets: {
    // Everything the infrastructure offers, for the owner's own tenant. Tool credentials are
    // still named one by one in the tenant entry ("secrets"); nothing is granted implicitly.
    owner: {
      profiles: ["shell", "browser", "agents"], network: ["none", "egress"], maxSessions: 8, maxMemoryMb: 4096, maxCpus: 2,
      maxPids: 1024, maxTimeoutMs: 3_600_000, maxOutputBytes: 16_777_216, maxFileBytes: 104_857_600, maxWorkspaceMb: 20_480,
      maxProcesses: 16, maxTotalMemoryMb: 8192, maxTotalCpus: 3, egressAllow: ["*"],
    },
  },
  tenants: {},
};

const LIMIT_KEYS = Object.keys(DEFAULT_POLICY.default) as (keyof Limits)[];
const HOST_PATTERN = /^(\*|(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*)$/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function positive(value: unknown, where: string, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > max) throw new Error(`${where} must be a number in (0, ${max}]`);
  return value;
}

function strings(value: unknown, where: string, check: (s: string) => boolean): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && check(v))) throw new Error(`${where} has an invalid entry`);
  return [...new Set(value as string[])];
}

function limits(raw: Record<string, unknown>, where: string, profiles: Record<string, Profile>, partial: boolean, extra: string[] = []): Partial<Limits> {
  const out: Partial<Limits> = {};
  for (const key of Object.keys(raw)) if (!LIMIT_KEYS.includes(key as keyof Limits) && !extra.includes(key)) throw new Error(`${where}.${key} is not a known limit`);
  for (const key of LIMIT_KEYS) {
    const value = raw[key];
    if (value === undefined) {
      if (!partial) throw new Error(`${where}.${key} is required`);
      continue;
    }
    switch (key) {
      case "profiles": out.profiles = strings(value, `${where}.profiles`, (p) => p in profiles); break;
      case "network": out.network = strings(value, `${where}.network`, (n) => n === "none" || n === "egress") as Network[]; break;
      case "secrets": out.secrets = strings(value, `${where}.secrets`, (s) => SECRET_NAME.test(s)); break;
      case "maxCpus": out.maxCpus = positive(value, `${where}.maxCpus`, 16); break;
      case "maxMemoryMb": out.maxMemoryMb = positive(value, `${where}.maxMemoryMb`, 16_384); break;
      case "maxSessions": out.maxSessions = Math.floor(positive(value, `${where}.maxSessions`, 256)); break;
      case "maxPids": out.maxPids = Math.floor(positive(value, `${where}.maxPids`, 32_768)); break;
      case "maxTimeoutMs": out.maxTimeoutMs = Math.floor(positive(value, `${where}.maxTimeoutMs`, 3_600_000)); break;
      case "maxOutputBytes": out.maxOutputBytes = Math.floor(positive(value, `${where}.maxOutputBytes`, 16_777_216)); break;
      case "maxFileBytes": out.maxFileBytes = Math.floor(positive(value, `${where}.maxFileBytes`, 104_857_600)); break;
      case "maxWorkspaceMb": out.maxWorkspaceMb = Math.floor(positive(value, `${where}.maxWorkspaceMb`, 102_400)); break;
      case "maxProcesses": out.maxProcesses = Math.floor(positive(value, `${where}.maxProcesses`, 256)); break;
      case "maxTotalMemoryMb": out.maxTotalMemoryMb = Math.floor(positive(value, `${where}.maxTotalMemoryMb`, 131_072)); break;
      case "maxTotalCpus": out.maxTotalCpus = positive(value, `${where}.maxTotalCpus`, 64); break;
      case "egressAllow": out.egressAllow = strings(value, `${where}.egressAllow`, (h) => HOST_PATTERN.test(h)); break;
    }
  }
  return out;
}

/** Validates a policy document; unknown keys are errors, so a typo never silently widens access. */
export function parsePolicy(doc: unknown): Policy {
  if (typeof doc !== "object" || doc === null) throw new Error("policy must be a JSON object");
  const raw = doc as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (!["global", "profiles", "default", "presets", "tenants", "$comment"].includes(key)) throw new Error(`policy.${key} is not a known key`);
  const profiles: Record<string, Profile> = { ...DEFAULT_POLICY.profiles };
  for (const [id, p] of Object.entries((raw.profiles ?? {}) as Record<string, Record<string, unknown>>)) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(id) || typeof p?.image !== "string" || !/^[a-z0-9][a-z0-9._/:@-]{0,200}$/.test(p.image)) throw new Error(`policy.profiles.${id} is invalid`);
    profiles[id] = { image: p.image, description: String(p.description ?? id), shmMb: Math.floor(positive(p.shmMb ?? 64, `policy.profiles.${id}.shmMb`, 4096)) };
  }
  const g = (raw.global ?? {}) as Record<string, unknown>;
  const global = {
    maxSessions: Math.floor(positive(g.maxSessions ?? DEFAULT_POLICY.global.maxSessions, "policy.global.maxSessions", 1024)),
    idleTtlSeconds: Math.floor(positive(g.idleTtlSeconds ?? DEFAULT_POLICY.global.idleTtlSeconds, "policy.global.idleTtlSeconds", 604_800)),
    maxTtlSeconds: Math.floor(positive(g.maxTtlSeconds ?? DEFAULT_POLICY.global.maxTtlSeconds, "policy.global.maxTtlSeconds", 2_592_000)),
    sandboxCpuShares: Math.floor(positive(g.sandboxCpuShares ?? DEFAULT_POLICY.global.sandboxCpuShares, "policy.global.sandboxCpuShares", 1024)),
  };
  for (const key of Object.keys(g)) if (!(key in global)) throw new Error(`policy.global.${key} is not a known key`);
  const base = { ...DEFAULT_POLICY.default, ...limits((raw.default ?? {}) as Record<string, unknown>, "policy.default", profiles, true) } as Limits;
  const presets: Record<string, Partial<Limits>> = { ...DEFAULT_POLICY.presets };
  for (const [id, p] of Object.entries((raw.presets ?? {}) as Record<string, Record<string, unknown>>)) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(id)) throw new Error(`policy.presets.${id} is invalid`);
    presets[id] = limits(p, `policy.presets.${id}`, profiles, true);
  }
  const tenants: Record<string, Partial<Limits>> = {};
  for (const [tenant, t] of Object.entries((raw.tenants ?? {}) as Record<string, Record<string, unknown>>)) {
    if (!UUID.test(tenant)) throw new Error(`policy.tenants key ${tenant} must be a tenant UUID`);
    const preset = t.preset;
    if (preset !== undefined && (typeof preset !== "string" || !(preset in presets))) throw new Error(`policy.tenants.${tenant}.preset must name a preset`);
    tenants[tenant] = { ...(preset ? presets[preset as string] : {}), ...limits(t, `policy.tenants.${tenant}`, profiles, true, ["preset"]) };
  }
  return { global, profiles, default: base, presets, tenants };
}

export function loadPolicy(file: string | undefined): Policy {
  if (!file) return DEFAULT_POLICY;
  return parsePolicy(JSON.parse(readFileSync(file, "utf8")));
}

export function limitsFor(policy: Policy, tenantId: string): Limits {
  return { ...policy.default, ...(policy.tenants[tenantId] ?? {}) };
}

/** Whether `host` (lowercase name or IP literal) matches one of the patterns. */
export function hostAllowed(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return patterns.some((p) => p === "*" || p === h || (p.startsWith("*.") && h.endsWith(p.slice(1))));
}

/**
 * An engagement scope bound into a session's egress credential: host patterns, and exclusions
 * prefixed with "!". A host must match an inclusion and no exclusion. Exclusions win.
 */
export function scopeAllows(host: string, scope: string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const deny = scope.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  const allow = scope.filter((p) => !p.startsWith("!"));
  return !hostAllowed(h, deny) && allow.length > 0 && hostAllowed(h, allow);
}

/** Validate a session egress scope: 1-32 entries; "*" alone is not a scope. */
export function parseEgressScope(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) throw new Error("egressScope must list 1-32 host patterns");
  const scope = value.map((v) => (typeof v === "string" ? v.trim().toLowerCase() : ""));
  for (const entry of scope) {
    const pattern = entry.startsWith("!") ? entry.slice(1) : entry;
    if (pattern === "*" || !HOST_PATTERN.test(pattern)) throw new Error(`egressScope entry ${JSON.stringify(entry)} is not a host pattern`);
  }
  if (!scope.some((e) => !e.startsWith("!"))) throw new Error("egressScope needs at least one inclusion");
  return [...new Set(scope)].sort();
}

export const encodeEgressScope = (scope: string[]) => Buffer.from(scope.join(","), "utf8").toString("hex");
export const decodeEgressScope = (hex: string) => Buffer.from(hex, "hex").toString("utf8").split(",").filter(Boolean);
