import { badRequest } from "./errors.ts";

/** Explicit allowlist parsing: request bodies never reach SQL as-is. */
export function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > max) {
    throw badRequest(`${label} must be nonempty and at most ${max} characters`);
  }
  return value.trim();
}

export function optionalText(value: unknown, label: string, max = 4000): string | null {
  return value === undefined || value === null || value === "" ? null : text(value, label, max);
}

/** Accepts epoch milliseconds or an ISO-8601 string. */
export function instant(value: unknown, label: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 8_640_000_000_000_000) throw badRequest(`${label} must be a valid timestamp`);
  return new Date(ms);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw badRequest(`${label} must be a UUID`);
  return value.toLowerCase();
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw badRequest("Body must be a JSON object");
  return value as Record<string, unknown>;
}
