import { ToolError } from "../errors.js";

/** Offset (ms) of an IANA time zone at a given UTC instant. */
export function tzOffsetMs(utcMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Converts a "wall clock" date/time in a time zone to epoch (seconds). */
export function zonedToUnix(y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let ts = guess - tzOffsetMs(guess, timeZone);
  ts = guess - tzOffsetMs(ts, timeZone); // second pass for DST changes
  return Math.floor(ts / 1000);
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?$/;

function assertRealDate(y: number, mo: number, d: number, raw: string): void {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new ToolError("VALIDATION", `The date "${raw}" does not exist in the calendar.`);
  }
  if (y < 1900 || y > 2200) throw new ToolError("VALIDATION", `Year out of range in "${raw}".`);
}

/**
 * Accepted formats (strict, no day/month ambiguity):
 *  - unix seconds (number or digit string, 9-10 digits)
 *  - "YYYY-MM-DD" (midnight in the account's time zone)
 *  - "YYYY-MM-DDTHH:mm[:ss]" (account local time) or with "Z" / "+hh:mm"
 */
export function parseStrictDate(input: unknown, timeZone: string, dateOnly = false): number {
  if (typeof input === "number" || (typeof input === "string" && /^\d+$/.test(input.trim()))) {
    const n = Number(input);
    if (!Number.isInteger(n) || n < 1e8 || n > 1e10) {
      throw new ToolError("VALIDATION", `Invalid timestamp "${input}": it must be unix SECONDS (10 digits).`);
    }
    return n;
  }
  if (typeof input !== "string") {
    throw new ToolError("VALIDATION", "The date must be ISO text (YYYY-MM-DD) or unix seconds.");
  }
  const raw = input.trim();
  let m = DATE_RE.exec(raw);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    assertRealDate(y, mo, d, raw);
    return zonedToUnix(y, mo, d, 0, 0, 0, timeZone);
  }
  m = DATETIME_RE.exec(raw);
  if (m) {
    if (dateOnly) throw new ToolError("VALIDATION", `This field only accepts a date (YYYY-MM-DD), not a time: "${raw}".`);
    const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number) as [
      number, number, number, number, number, number,
    ];
    assertRealDate(y, mo, d, raw);
    if (h > 23 || mi > 59 || s > 59) throw new ToolError("VALIDATION", `Invalid time in "${raw}".`);
    const tz = m[7];
    if (tz) {
      const ms = Date.parse(raw.replace(" ", "T"));
      if (Number.isNaN(ms)) throw new ToolError("VALIDATION", `Invalid date: "${raw}".`);
      return Math.floor(ms / 1000);
    }
    return zonedToUnix(y, mo, d, h, mi, s, timeZone);
  }
  throw new ToolError(
    "VALIDATION",
    `Unsupported date format: "${raw}". Use YYYY-MM-DD or YYYY-MM-DDTHH:mm (formats like 05/06/2026 are rejected because they are ambiguous).`,
  );
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
