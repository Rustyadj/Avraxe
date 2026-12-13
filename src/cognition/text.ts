import { createHash } from "node:crypto";

/** Canonical form used for deduplication and erasure tombstones. */
export function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s​]+/g, " ").replace(/[.!?;,:'"`]+/g, "").trim();
}

export const contentHash = (text: string) => createHash("sha256").update(normalize(text)).digest("hex");
export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const STOP = new Set("a an and are as at be by for from has have i in is it of on or our that the this to was we were will with you your".split(" "));

export function terms(text: string): Set<string> {
  return new Set(normalize(text).split(/[^a-z0-9._:-]+/).filter((t) => t.length > 1 && !STOP.has(t)));
}

/** Jaccard similarity of content terms: 1 means the same vocabulary. */
export function similarity(a: string | Set<string>, b: string | Set<string>): number {
  const x = typeof a === "string" ? terms(a) : a;
  const y = typeof b === "string" ? terms(b) : b;
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared);
}

export function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length >= 8 && s.length <= 600);
}

export const clip = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max - 1) + "…");
