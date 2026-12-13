import { getAgent } from "../agents/agents.ts";
import type { Queryable } from "../db/pool.ts";
import type { Principal } from "../identity/principals.ts";
import { snapshot, type TimePoint } from "./memory.ts";

type Assertion = { kind: "boolean"; value: boolean } | { kind: "range"; min: bigint | null; max: bigint | null };
type Claim = { subject: string; attribute: string; assertion: Assertion; quote: string };

const UNITS: Record<string, [string, bigint]> = {
  second: ["duration", 1n], minute: ["duration", 60n], hour: ["duration", 3600n], day: ["duration", 86400n],
  byte: ["size", 1n], kilobyte: ["size", 1000n], megabyte: ["size", 1000000n],
  kibibyte: ["size", 1024n], mebibyte: ["size", 1048576n],
};

function incompatible(a: Assertion, b: Assertion): boolean {
  if (a.kind === "boolean" && b.kind === "boolean") return a.value !== b.value;
  if (a.kind !== "range" || b.kind !== "range") return false;
  return (a.max !== null && b.min !== null && a.max < b.min) ||
    (b.max !== null && a.min !== null && b.max < a.min);
}
const POLARITIES: Record<string, [string, boolean]> = {
  enabled: ["enabled", true], disabled: ["enabled", false],
  online: ["online", true], offline: ["online", false],
  required: ["required", true], optional: ["required", false],
  encrypted: ["encrypted", true], unencrypted: ["encrypted", false],
  available: ["available", true], unavailable: ["available", false],
  supported: ["supported", true], unsupported: ["supported", false],
};

function claims(prose: string): Claim[] {
  const results: Claim[] = [];
  for (const sentence of prose.split(/(?<=[.!?])\s+|\r?\n/)) {
    const quote = sentence.trim();
    const match = /^([\p{L}\p{N}][\p{L}\p{N} .'_-]{1,100}?)\s+(?:is|are)\s+(not\s+)?([^.!?]+(?:\.\d+[^.!?]*)?)\.?$/iu.exec(quote);
    if (!match) continue;
    const subject = match[1]!.normalize("NFKC").toLowerCase().replace(/^the\s+/, "").replace(/\s+/g, " ");
    const raw = match[3]!.toLowerCase().trim();
    if (/^(?:it|they|this|that|these|those|we|you|i)$/.test(subject) ||
      /\b(?:previously|formerly|reportedly|possibly|nowadays|currently|tomorrow|yesterday|sometimes|usually|only|unless|before|after|when|if)\b/.test(subject + " " + raw)) continue;
    const polarity = Object.hasOwn(POLARITIES, raw) ? POLARITIES[raw] : undefined;
    if (polarity) {
      results.push({ subject, attribute: polarity[0], assertion: { kind: "boolean", value: match[2] ? !polarity[1] : polarity[1] }, quote });
      continue;
    }
    const quantity = /^(?:(at least|at most|exactly)\s+)?(\d{1,10})(?:\.(\d{1,6}))?\s+([a-z]+)$/.exec(raw);
    if (quantity && !match[2] && /\b(?:period|timeout|interval|limit|size|capacity|duration)$/.test(subject)) {
      const word = quantity[4]!.replace(/s$/, "");
      if (!Object.hasOwn(UNITS, word)) continue;
      const [attribute, unit] = UNITS[word]!;
      const [qualifier, integer, fractional] = quantity.slice(1, 4);
      const value = (BigInt(integer!) * 1000000n + BigInt((fractional ?? "").padEnd(6, "0"))) * unit;
      results.push({ subject, attribute, quote, assertion: {
        kind: "range", min: qualifier === "at most" ? null : value, max: qualifier === "at least" ? null : value,
      } });
    }
  }
  return results;
}

/** Return evidence for narrowly defined contradictory assertions. Observations and their histories are unaffected. */
export async function proseContradictions(q: Queryable, principal: Principal, agentId: string, prose: string, at: TimePoint) {
  const proposed = claims(prose);
  if (!proposed.length) {
    await getAgent(q, principal, agentId);
    return { recognizedClaims: 0, candidates: [] };
  }
  const bySubject = new Map<string, Claim[]>();
  for (const claim of proposed) {
    const key = JSON.stringify([claim.subject, claim.attribute]);
    const entries = bySubject.get(key) ?? [];
    entries.push(claim);
    bySubject.set(key, entries);
  }
  const visible = await snapshot(q, principal, agentId, at);
  const candidates = [];
  for (const row of visible) {
    for (const existing of claims(row.content)) {
      const match = bySubject.get(JSON.stringify([existing.subject, existing.attribute]))
        ?.find((claim) => incompatible(claim.assertion, existing.assertion));
      if (!match) continue;
      candidates.push({
        memoryId: row.id, logicalId: row.logical_id, subject: existing.subject, attribute: existing.attribute,
        existingQuote: existing.quote, proposedQuote: match.quote, source: row.source,
        validFrom: row.valid_from, validTo: row.valid_to, recordedFrom: row.recorded_from,
      });
      break;
    }
    if (candidates.length === 25) break;
  }
  return { recognizedClaims: proposed.length, candidates };
}

/** Pairwise detection over stored memories, for background consolidation. Same narrow rules as above. */
export function contradictingPairs<T extends { id: string; content: string }>(rows: T[], limit = 50) {
  const index = new Map<string, { row: T; claim: Claim }[]>();
  const pairs: { a: T; b: T; subject: string; attribute: string; quoteA: string; quoteB: string }[] = [];
  for (const row of rows) {
    for (const claim of claims(row.content)) {
      const key = JSON.stringify([claim.subject, claim.attribute]);
      const prior = index.get(key) ?? [];
      for (const other of prior) {
        if (other.row.id !== row.id && incompatible(other.claim.assertion, claim.assertion)) {
          pairs.push({ a: other.row, b: row, subject: claim.subject, attribute: claim.attribute, quoteA: other.claim.quote, quoteB: claim.quote });
          if (pairs.length >= limit) return pairs;
        }
      }
      prior.push({ row, claim });
      index.set(key, prior);
    }
  }
  return pairs;
}
