/** Display formatting. Pure functions; every time shown in the console goes through here. */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const toDate = (value) => (value instanceof Date ? value : new Date(value));
const valid = (date) => Number.isFinite(date.getTime());

/** "Dec 16, 14:05", with the year when it is not this year. */
export function dateTime(value) {
  if (value === null || value === undefined || value === "") return "";
  const date = toDate(value);
  if (!valid(date)) return "";
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** "Dec 16, 2026". */
export function date(value) {
  const d = toDate(value);
  return valid(d) ? d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
}

/** Full, unambiguous timestamp for titles and tooltips. */
export function fullDateTime(value) {
  const d = toDate(value);
  return valid(d) ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" }) : "";
}

/** "just now", "5m ago", "in 3d". */
export function relative(value, now = Date.now()) {
  const d = toDate(value);
  if (!valid(d)) return "";
  const delta = d.getTime() - now;
  const span = Math.abs(delta);
  const suffix = (text) => (delta > 0 ? `in ${text}` : `${text} ago`);
  if (span < 45_000) return "just now";
  if (span < HOUR) return suffix(`${Math.round(span / MINUTE)}m`);
  if (span < DAY) return suffix(`${Math.round(span / HOUR)}h`);
  if (span < 30 * DAY) return suffix(`${Math.round(span / DAY)}d`);
  if (span < 365 * DAY) return suffix(`${Math.round(span / (30 * DAY))}mo`);
  return suffix(`${(span / (365 * DAY)).toFixed(1)}y`);
}

export function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : "—";
}

/** 0.8123 → "0.81"; null → "—". */
export function decimal(value, digits = 2) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";
}

/** "needs_review" → "Needs review". */
export function humanize(value) {
  if (!value) return "";
  const text = String(value).replace(/[_.-]+/g, " ").trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function truncate(value, max) {
  const text = String(value ?? "");
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

export function json(value) {
  return JSON.stringify(value, null, 2);
}

export function initials(name) {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? parts[0]?.[1] ?? "")).toUpperCase();
}

/** A `datetime-local` input value as ISO, or undefined when empty. */
export function localToIso(value) {
  if (!value) return undefined;
  const d = new Date(value);
  return valid(d) ? d.toISOString() : undefined;
}

/** An instant as a `datetime-local` input value in the user's zone. */
export function isoToLocal(value) {
  const d = toDate(value);
  if (!valid(d)) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
