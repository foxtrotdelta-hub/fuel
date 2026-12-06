// =============================================================================
// util.ts: small helpers for dates and numbers, used everywhere else.
//
// Dates in this app are plain strings like "2026-12-06" (year-month-day).
// That format has a handy property: comparing two of them as text gives the
// same answer as comparing them as dates ("2026-12-06" < "2026-12-13"), so the
// rest of the code can use < and > on dates directly.
// =============================================================================

/**
 * Today's date in a given time zone, e.g. todayIn("Europe/Brussels") → "2026-12-06".
 *
 * Why a time zone? The server runs somewhere in the world on UTC time. At 00:30 in
 * Brussels it is still "yesterday" in UTC, so without this a late-night snack
 * would land on the wrong day.
 * "en-CA" is used only because Canadian formatting happens to be YYYY-MM-DD.
 */
export function todayIn(tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** Current clock time in a time zone, e.g. "13:05". Used to timestamp meals. */
export function timeIn(tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
}

/**
 * Move a date forward or back: addDays("2026-12-06", 1) → "2026-12-07", addDays(x, -1) → the day before.
 * We work at 12:00 UTC so that daylight-saving changes can never push us into the wrong day.
 */
export function addDays(date: string, n: number): string {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10); // "2026-12-07T12:00:00.000Z" → first 10 characters
}

/**
 * True if `s` looks like "YYYY-MM-DD". Used to check dates coming from the browser.
 * The `s is string` part tells TypeScript "after this check returns true, treat s as a string".
 */
export function isDate(s: unknown): s is string {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

/** Round to the nearest step: round(1234, 10) → 1230, round(87, 5) → 85. Keeps targets readable. */
export const round = (n: number, step = 1) => Math.round(n / step) * step;

/** Keep a number between lo and hi: clamp(1.8, 0.6, 1.4) → 1.4. */
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
