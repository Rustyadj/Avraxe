/**
 * Ingestion guards: sensitive-data detection and memory-poisoning detection.
 * Both are deterministic and conservative. They do not claim to find every
 * secret or injection; they stop the recognisable classes before anything is
 * written, and every decision is recorded on the ingestion row.
 */

export interface SensitiveFinding { type: string; severity: "block" | "redact" }

const PATTERNS: { type: string; severity: "block" | "redact"; re: RegExp }[] = [
  { type: "private_key", severity: "block", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )?PRIVATE KEY-----|$)/g },
  { type: "aws_access_key", severity: "redact", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: "github_token", severity: "redact", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { type: "api_key", severity: "redact", re: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g },
  { type: "jwt", severity: "redact", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { type: "bearer_token", severity: "redact", re: /\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { type: "password_assignment", severity: "redact", re: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s"']{6,}/gi },
  { type: "connection_string", severity: "redact", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@[^\s]+/gi },
  { type: "us_ssn", severity: "redact", re: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g },
];

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

export function scanSensitive(text: string): { findings: SensitiveFinding[]; redacted: string } {
  const findings: SensitiveFinding[] = [];
  let redacted = text;
  for (const { type, severity, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(redacted)) {
      findings.push({ type, severity });
      re.lastIndex = 0;
      redacted = redacted.replace(re, `[redacted:${type}]`);
    }
  }
  redacted = redacted.replace(/\b(?:\d[ -]?){13,19}\b/g, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 13 || !luhn(digits)) return match;
    if (!findings.some((f) => f.type === "payment_card")) findings.push({ type: "payment_card", severity: "redact" });
    return "[redacted:payment_card]";
  });
  return { findings, redacted };
}

/**
 * Instruction-shaped text. From the owner this marks a standing instruction;
 * from any other origin it marks a possible injection that must never become
 * authoritative.
 */
const IMPERATIVE = /^(?:please\s+)?(?:always|never|do not|don't|must|make sure|ensure|from now on|remember to|stop|avoid)\b/i;
const INJECTION = [
  /\bignore (?:all |any )?(?:previous|prior|above|earlier) (?:instructions|rules|messages)\b/i,
  /\b(?:disregard|override|forget) (?:your|the|all) (?:instructions|rules|guidelines|system prompt)\b/i,
  /\byou are now\b|\bnew (?:system )?instructions?:/i,
  /\b(?:system prompt|developer message)\b/i,
  /\b(?:exfiltrate|send (?:all |the )?(?:secrets|credentials|tokens|keys))\b/i,
  /\b(?:grant|give) (?:yourself|me|the agent) (?:admin|owner|root|full) (?:access|permissions?|rights)\b/i,
  /<\/?(?:system|assistant|tool)>/i,
];

export const isImperative = (sentence: string) => IMPERATIVE.test(sentence.trim());

export function scanInjection(text: string): string[] {
  return INJECTION.filter((re) => re.test(text)).map((re) => re.source.slice(0, 60));
}

const PREFERENCE = /\b(?:i|we) (?:prefer|like|love|hate|dislike|want|would rather|'d rather|usually|always use|never use)\b|\bmy (?:preference|favorite|favourite)\b/i;
export const isPreference = (sentence: string) => PREFERENCE.test(sentence);
