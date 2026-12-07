// ---------------------------------------------------------------------------
// dates.js — the date formatting and date-code helpers this site repeats.
//
// `monthLabel` had drifted into four near-copies (admin.js, schedule.js,
// stats.js, email.js, plus `monthLabelFor` in app.js) that were not quite
// identical: stats used short month names, admin had a "(none)" guard for a
// missing month. Those differences are preserved here as separate exports
// rather than flattened, so no call site changes behaviour.
//
// Everything here is pure and timezone-safe: dates are built from their
// parts with `new Date(y, m-1, d)` (local midnight) rather than parsed from
// an ISO string, which `Date` would read as UTC and shift backwards for
// anyone west of Greenwich — turning "Sunday, August 2" into August 1.
// ---------------------------------------------------------------------------

/** "2026-08" -> "August 2026". Empty string for a missing month. */
export function monthLabel(yearMonth) {
  if (!yearMonth) return "";
  const [y, m] = yearMonth.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });
}

/** "2026-08" -> "Aug 2026". For tables where the long form won't fit. */
export function monthLabelShort(yearMonth) {
  if (!yearMonth) return "";
  const [y, m] = yearMonth.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-US", {
    month: "short",
    year: "numeric",
  });
}

/** "2026-08-02" -> "Aug 2". */
export function formatShortDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

/**
 * "2026-08-02" -> "080226". USCCB's daily-readings URLs are keyed MMDDYY.
 *
 * Note this is NOT the same digit order as campaignCodeFor below. Same six
 * digits, different arrangement — they are derived from the ISO date
 * independently so they can't drift, but don't substitute one for the other.
 */
export function usccbCodeFor(iso) {
  const [y, m, d] = iso.split("-");
  return `${m}${d}${y.slice(2)}`;
}

/**
 * "2026-08-02" -> "260802". Used for utm_campaign=weekly_YYMMDD, which sorts
 * chronologically as a string — the reason it isn't MMDDYY like the USCCB code.
 */
export function campaignCodeFor(iso) {
  const [y, m, d] = iso.split("-");
  return `${y.slice(2)}${m}${d}`;
}
