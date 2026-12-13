// Evidence-linked event-time extraction.
//
// A memory carries several distinct times. memory_versions already records two:
// valid time (valid_from/valid_to: when the fact holds) and recorded time
// (recorded_from/recorded_to: when Avraxe learned it). For a conversation or
// observation, valid_from is the statement time: when the user said it or the
// agent observed it. None of these is the event's occurrence time. "Last Saturday
// I went to a concert", said on a Thursday, describes an event nine days before
// the conversation; "on March 15th" names a date that may be months away from it.
//
// This module extracts occurrence times from the text, resolved against the
// statement time, and keeps the evidence span and how the time was derived:
//   stated   : the text names the date, year included (2023-03-15, March 15, 2023)
//   relative : resolved from a relative phrase against the statement time (yesterday, 3 weeks ago)
//   inferred : part of the date was supplied by inference (March 15 with no year)
// Uncertainty is a range plus a confidence, never a fabricated precise date. Text
// with no temporal expression produces no rows: absence is not evidence of a time.

import type { Db, Queryable } from "../db/pool.ts";

export const EXTRACTOR = "avraxe-event-time-v1";
const DAY = 86_400_000;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_ABBR = MONTHS.map((m) => m.slice(0, 3));
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  "a couple of": 2, "a few": 3, couple: 2, few: 3,
};

export type Granularity = "day" | "week" | "month" | "year" | "range";
export type Basis = "stated" | "relative" | "inferred";

export interface EventTime {
  from: Date;
  /** Exclusive. */
  to: Date;
  granularity: Granularity;
  basis: Basis;
  confidence: number;
  /** The matched phrase with a little surrounding text. */
  evidence: string;
}

const startOfDay = (t: number) => Math.floor(t / DAY) * DAY;
const dayRange = (t: number, slackDays = 0) => ({ from: new Date(startOfDay(t) - slackDays * DAY), to: new Date(startOfDay(t) + (1 + slackDays) * DAY) });
const monthIndex = (raw: string) => {
  const m = raw.toLowerCase().replace(/\.$/, "");
  const full = MONTHS.indexOf(m);
  return full >= 0 ? full : MONTH_ABBR.indexOf(m.slice(0, 3)) >= 0 && (m.length === 3 || m === "sept") ? MONTH_ABBR.indexOf(m.slice(0, 3)) : -1;
};
/** The year that puts month/day nearest the statement time (plans and recollections both occur). */
function nearestYear(month: number, day: number, anchor: Date): number {
  const y = anchor.getUTCFullYear();
  let best = y, bestGap = Infinity;
  for (const year of [y - 1, y, y + 1]) {
    const gap = Math.abs(Date.UTC(year, month, day) - anchor.getTime());
    if (gap < bestGap) { best = year; bestGap = gap; }
  }
  return best;
}
const validDate = (year: number, month: number, day: number) => {
  const d = new Date(Date.UTC(year, month, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month && d.getUTCDate() === day ? d : null;
};

const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const NUM_RE = "(\\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a couple of|a few)";

/** All event times stated or implied in `text`, resolved against the statement time `anchor`. */
export function extractEventTimes(text: string, anchor: Date): EventTime[] {
  const out: EventTime[] = [];
  const taken: [number, number][] = [];
  const now = anchor.getTime();
  const free = (start: number, end: number) => !taken.some(([s, e]) => start < e && end > s);
  const push = (match: RegExpMatchArray, t: Omit<EventTime, "evidence">) => {
    const start = match.index!, end = start + match[0].length;
    if (!free(start, end) || !(t.to > t.from)) return;
    taken.push([start, end]);
    const evidence = text.slice(Math.max(0, start - 60), Math.min(text.length, end + 60)).replace(/\s+/g, " ").trim().slice(0, 300);
    out.push({ ...t, evidence });
  };
  const scan = (re: RegExp, handle: (m: RegExpMatchArray) => Omit<EventTime, "evidence"> | null) => {
    for (const m of text.matchAll(re)) { const t = handle(m); if (t) push(m, t); }
  };

  // ISO dates.
  scan(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => {
    const d = validDate(+m[1]!, +m[2]! - 1, +m[3]!);
    return d ? { ...dayRange(d.getTime()), granularity: "day", basis: "stated", confidence: 0.95 } : null;
  });
  // "March 15th, 2023", "March 15"
  scan(new RegExp(`\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "gi"), (m) => {
    const month = monthIndex(m[1]!); const day = +m[2]!;
    if (month < 0 || day < 1 || day > 31) return null;
    if (month === 4 && !m[3] && !/\d(?:st|nd|rd|th)/i.test(m[0])) {
      // "may 5" is usually a date, but "may" is also a verb ("I may 3D print"): require an ordinal or a year.
      return null;
    }
    const year = m[3] ? +m[3] : nearestYear(month, day, anchor);
    const d = validDate(year, month, day);
    return d ? { ...dayRange(d.getTime()), granularity: "day", basis: m[3] ? "stated" : "inferred", confidence: m[3] ? 0.95 : 0.75 } : null;
  });
  // "15th of March 2023", "the 3rd of May"
  scan(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+of\\s+${MONTH_RE}(?:,?\\s+(\\d{4}))?\\b`, "gi"), (m) => {
    const day = +m[1]!; const month = monthIndex(m[2]!);
    if (month < 0) return null;
    const year = m[3] ? +m[3] : nearestYear(month, day, anchor);
    const d = validDate(year, month, day);
    return d ? { ...dayRange(d.getTime()), granularity: "day", basis: m[3] ? "stated" : "inferred", confidence: m[3] ? 0.95 : 0.75 } : null;
  });
  // Relative days.
  scan(/\b(yesterday|today|this (?:morning|afternoon|evening)|tonight|earlier today|the day before yesterday)\b/gi, (m) => {
    const w = m[1]!.toLowerCase();
    const back = w === "yesterday" ? 1 : w === "the day before yesterday" ? 2 : 0;
    return { ...dayRange(now - back * DAY), granularity: "day", basis: "relative", confidence: 0.85 };
  });
  scan(new RegExp(`\\b${NUM_RE}\\s+(day|week|month|year)s?\\s+ago\\b`, "gi"), (m) => {
    const n = NUMBER_WORDS[m[1]!.toLowerCase()] ?? Number(m[1]);
    if (!Number.isFinite(n) || n <= 0 || n > 400) return null;
    const unit = m[2]!.toLowerCase();
    const days = unit === "day" ? n : unit === "week" ? 7 * n : unit === "month" ? 30 * n : 365 * n;
    // People round: "a week ago" means six to nine days, "two months ago" a few weeks either side.
    const slack = unit === "day" ? Math.max(0, Math.round(n * 0.15)) : unit === "week" ? Math.max(2, Math.round(n * 1.5)) : unit === "month" ? Math.max(10, 5 * n) : 60;
    const centre = now - days * DAY;
    return { from: new Date(startOfDay(centre) - slack * DAY), to: new Date(startOfDay(centre) + (1 + slack) * DAY),
      granularity: unit === "day" && n <= 3 ? "day" : "range", basis: "relative", confidence: unit === "day" ? 0.8 : 0.6 };
  });
  scan(/\blast (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, (m) => {
    let back = (anchor.getUTCDay() - WEEKDAYS.indexOf(m[1]!.toLowerCase()) + 7) % 7;
    if (back === 0) back = 7;
    // "Last Friday" said on a Saturday can mean the day before or eight days before.
    return { ...dayRange(now - back * DAY, back <= 2 ? 7 : 1), granularity: "range", basis: "relative", confidence: 0.7 };
  });
  scan(/\b(?:on|this past) (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, (m) => {
    let back = (anchor.getUTCDay() - WEEKDAYS.indexOf(m[1]!.toLowerCase()) + 7) % 7;
    if (back === 0) back = 7;
    return { ...dayRange(now - back * DAY, 1), granularity: "range", basis: "inferred", confidence: 0.45 };
  });
  scan(/\b(last|this past) weekend\b/gi, (m) => {
    const back = (anchor.getUTCDay() + 1) % 7 || 7;
    return { from: new Date(startOfDay(now - (back + 1) * DAY)), to: new Date(startOfDay(now - (back - 2) * DAY)), granularity: "range", basis: "relative", confidence: 0.75 };
  });
  scan(/\b(last|past|previous) week\b/gi, () => ({ from: new Date(startOfDay(now - 14 * DAY)), to: new Date(startOfDay(now) + DAY), granularity: "week", basis: "relative", confidence: 0.6 }));
  scan(/\b(last|past|previous) month\b/gi, () => {
    const y = anchor.getUTCFullYear(), mo = anchor.getUTCMonth();
    return { from: new Date(Date.UTC(y, mo - 1, 1)), to: new Date(Date.UTC(y, mo, 1)), granularity: "month", basis: "relative", confidence: 0.6 };
  });
  scan(/\b(last|past|previous) year\b/gi, () => {
    const y = anchor.getUTCFullYear();
    return { from: new Date(Date.UTC(y - 1, 0, 1)), to: new Date(Date.UTC(y, 0, 1)), granularity: "year", basis: "relative", confidence: 0.5 };
  });
  scan(/\b(the other day|a few days ago|recently)\b/gi, (m) => m[1]!.toLowerCase() === "recently"
    ? { from: new Date(startOfDay(now - 30 * DAY)), to: new Date(startOfDay(now) + DAY), granularity: "range", basis: "inferred", confidence: 0.3 }
    : { from: new Date(startOfDay(now - 7 * DAY)), to: new Date(startOfDay(now) + DAY), granularity: "range", basis: "relative", confidence: 0.45 });
  // Month names with a preposition ("in March", "since February 2022").
  scan(new RegExp(`\\b(?:in|during|since|until|through|early|late|mid|of|last)[ -]${MONTH_RE}(?:\\s+(\\d{4}))?\\b`, "gi"), (m) => {
    const month = monthIndex(m[1]!);
    if (month < 0) return null;
    const year = m[2] ? +m[2] : nearestYear(month, 15, anchor);
    return { from: new Date(Date.UTC(year, month, 1)), to: new Date(Date.UTC(year, month + 1, 1)), granularity: "month",
      basis: m[2] ? "stated" : "inferred", confidence: m[2] ? 0.85 : 0.6 };
  });
  // Years with a preposition ("in 2019").
  scan(/\b(?:in|during|since|of) ((?:19|20)\d{2})\b/gi, (m) => {
    const year = +m[1]!;
    return { from: new Date(Date.UTC(year, 0, 1)), to: new Date(Date.UTC(year + 1, 0, 1)), granularity: "year", basis: "stated", confidence: 0.7 };
  });
  return out;
}

/**
 * Extract event times for memory versions not yet scanned by this extractor.
 * Runs in the worker and in benchmarks, never in the request path. The statement
 * time used to resolve relative phrases is the version's valid_from.
 */
export async function backfillEventTimes(db: Db | Queryable, batch = 500): Promise<number> {
  const { rows } = await db.query<{ tenant_id: string; id: string; content: string; valid_from: Date }>(
    `SELECT v.tenant_id, v.id, v.content, v.valid_from FROM memory_versions v
      WHERE v.erased_at IS NULL AND NOT EXISTS (SELECT 1 FROM memory_event_scans s WHERE s.version_id = v.id AND s.extractor = $1)
      LIMIT $2`, [EXTRACTOR, batch]);
  if (!rows.length) return 0;
  const times: unknown[] = [];
  for (const row of rows) {
    for (const t of extractEventTimes(row.content, new Date(row.valid_from))) {
      times.push({ tenant_id: row.tenant_id, version_id: row.id, event_from: t.from.toISOString(), event_to: t.to.toISOString(),
        granularity: t.granularity, basis: t.basis, confidence: t.confidence, evidence: t.evidence, statement_time: new Date(row.valid_from).toISOString() });
    }
  }
  await db.query(
    `WITH s AS (INSERT INTO memory_event_scans (tenant_id, version_id, extractor)
                SELECT tenant_id, id, $1 FROM jsonb_to_recordset($2) AS x(tenant_id uuid, id uuid) ON CONFLICT DO NOTHING)
     INSERT INTO memory_event_times (tenant_id, version_id, event_from, event_to, granularity, basis, confidence, evidence, statement_time, extractor)
     SELECT x.tenant_id, x.version_id, x.event_from, x.event_to, x.granularity, x.basis, x.confidence, x.evidence, x.statement_time, $1
       FROM jsonb_to_recordset($3) AS x(tenant_id uuid, version_id uuid, event_from timestamptz, event_to timestamptz, granularity text,
                                         basis text, confidence real, evidence text, statement_time timestamptz)
       JOIN memory_versions v ON v.tenant_id = x.tenant_id AND v.id = x.version_id AND v.erased_at IS NULL`,
    [EXTRACTOR, JSON.stringify(rows.map((r) => ({ tenant_id: r.tenant_id, id: r.id }))), JSON.stringify(times)]);
  return rows.length;
}
