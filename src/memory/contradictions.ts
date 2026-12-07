import { getAgent } from "../agents/agents.ts";
import type { Queryable } from "../db/pool.ts";
import type { Principal } from "../identity/principals.ts";
import { snapshot, type TimePoint } from "./memory.ts";

type Claim = { subject: string; attribute: string; value: string; quote: string };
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
      results.push({ subject, attribute: polarity[0], value: String(match[2] ? !polarity[1] : polarity[1]), quote });
      continue;
    }
    const quantity = /^(\d{1,10}(?:\.\d{1,6})?)\s+(seconds?|minutes?|hours?|days?|bytes?)$/.exec(raw);
    if (quantity && !match[2] && /\b(?:period|timeout|interval|limit|size|capacity)$/.test(subject)) {
      results.push({ subject, attribute: quantity[2]!.replace(/s$/, ""), value: String(Number(quantity[1])), quote });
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
        ?.find((claim) => claim.value !== existing.value);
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
