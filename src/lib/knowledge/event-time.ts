// Event-time reasoning for retrieval.
//
// Two failure modes dominate temporal questions about an agent's own history:
//
// 1. Relative references ("5 days ago", "last Saturday", "in March") name a
//    window of valid time relative to when the question is asked. Lexical and
//    vector ranking ignore it, so the right episode loses to a similar one
//    from another week.
// 2. Questions that relate several events ("which came first, A or B",
//    "how long had I been X when I Y") need evidence for every event. A single
//    fused ranking is dominated by whichever event the wording favours.
//
// This module only parses. Retrieval decides how much weight a window gets
// and how event sub-queries are merged. Both are conservative: a query with
// no explicit cue is left unchanged.

const DAY = 86_400_000;
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, couple: 2, few: 3,
};
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export interface EventWindow {
  from: Date;
  to: Date;
  /** The phrase that produced the window, recorded so ranking is explicable. */
  cue: string;
}

const count = (raw: string) => NUMBER_WORDS[raw.toLowerCase()] ?? Number(raw);
const startOfDay = (t: number) => Math.floor(t / DAY) * DAY;

/**
 * The valid-time window a relative reference names, anchored at the instant
 * the question is asked. Windows are deliberately wider than the literal
 * reading: people say "a week ago" for six to nine days.
 */
export function relativeWindow(query: string, anchor: Date): EventWindow | null {
  const now = anchor.getTime();
  const q = query.toLowerCase();
  const span = (centerDaysAgo: number, slackDays: number, cue: string): EventWindow => ({
    from: new Date(startOfDay(now - (centerDaysAgo + slackDays) * DAY)),
    to: new Date(startOfDay(now - Math.max(0, centerDaysAgo - slackDays) * DAY) + DAY),
    cue,
  });

  let m = q.match(/\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a couple of|a few)\s+(day|week|month)s?\s+ago\b/);
  if (m) {
    const n = count(m[1]!.replace(/^a (couple|few) of$/, "$1"));
    const unit = m[2]!;
    if (Number.isFinite(n) && n > 0) {
      if (unit === "day") return span(n, Math.max(1, Math.round(n * 0.15)), m[0]);
      if (unit === "week") return span(n * 7, Math.max(2, Math.round(n * 1.5)), m[0]);
      return span(n * 30, Math.max(10, n * 5), m[0]);
    }
  }
  m = q.match(/\b(?:last|past|previous)\s+(two|three|four|five|six|several|few|\d+)\s+(day|week|month)s\b/);
  if (m) {
    const n = m[1] === "several" ? 4 : count(m[1]!);
    const days = (m[2] === "day" ? 1 : m[2] === "week" ? 7 : 30) * n;
    if (Number.isFinite(n) && n > 0) return { from: new Date(startOfDay(now - Math.round(days * 1.15) * DAY)), to: new Date(startOfDay(now) + DAY), cue: m[0] };
  }
  if (/\byesterday\b/.test(q)) return span(1, 1, "yesterday");
  m = q.match(/\blast (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (m) {
    const target = WEEKDAYS.indexOf(m[1]!);
    let back = (anchor.getUTCDay() - target + 7) % 7;
    if (back === 0) back = 7;
    return span(back, 1, m[0]);
  }
  if (/\blast weekend\b/.test(q)) {
    const back = (anchor.getUTCDay() + 1) % 7 || 7; // most recent Saturday
    return span(back, 2, "last weekend");
  }
  if (/\blast week\b/.test(q)) return span(7, 4, "last week");
  if (/\b(?:last|past) month\b/.test(q)) return span(30, 15, "last month");
  // Named months, alone or as a range ("in March and April", "between March and May").
  const named = [...q.matchAll(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/g)]
    .map((x) => MONTHS.indexOf(x[1]!));
  // "may" is also a verb; require a preposition before a lone "may".
  if (named.length && !(named.length === 1 && named[0] === 4 && !/\b(?:in|during|of|since|until|through|and) may\b/.test(q))) {
    const year = anchor.getUTCFullYear();
    const anchorMonth = anchor.getUTCMonth();
    const resolve = (month: number) => (month > anchorMonth ? year - 1 : year);
    const first = Math.min(...named);
    const last = Math.max(...named);
    return {
      from: new Date(Date.UTC(resolve(first), first, 1)),
      to: new Date(Date.UTC(resolve(last), last + 1, 1)),
      cue: named.map((i) => MONTHS[i]).join("+"),
    };
  }
  return null;
}

const clean = (part: string) => part.replace(/^[\s,:'"“”‘’-]+|[\s,?.'"“”‘’-]+$/g, "")
  .replace(/^(?:the (?:day|time|date) (?:when )?|when |that |my |the )/i, "").trim();
const useful = (parts: string[]) => {
  const kept = parts.map(clean).filter((p) => p.split(/\s+/).length >= 2);
  return kept.length >= 2 ? kept : [];
};

/**
 * The separate events a question relates, or an empty list when it relates
 * at most one. Each event becomes its own retrieval sub-query.
 */
export function eventClauses(query: string): string[] {
  // Only questions about order or elapsed time relate events. "The relationship between A and B"
  // is a single claim, not two events.
  if (!/\b(?:first|order|earlier|later|before|after|since|when|passed|elapsed|ago|how (?:many|much|long))\b/i.test(query)) return [];
  const quoted = [...query.matchAll(/['‘"“]([^'’"”]{6,200})['’"”]/g)].map((m) => m[1]!);
  if (quoted.length >= 2) return useful(quoted);
  let m = query.match(/\b(?:first|earlier|before|later|last|more recently|most recently)\b[^,]*,\s*(.+?)\s+or\s+(.+?)\??$/i);
  if (m) return useful([m[1]!, m[2]!]);
  m = query.match(/\bbetween\s+(.+?)\s+and\s+(.+?)\??$/i);
  if (m) return useful([m[1]!, m[2]!]);
  m = query.match(/\b(?:had i been|since i|have i been|did i (?:have|own|use))\s+(.+?)\s+(?:when|before|by the time|until)\s+(?:i\s+)?(.+?)\??$/i);
  if (m) return useful([m[1]!, m[2]!]);
  m = query.match(/\bhow (?:many|much|long)\b.*?\b(?:before|after)\s+(.+?)\s+did i\s+(.+?)\??$/i);
  if (m) return useful([m[1]!, m[2]!]);
  return [];
}
