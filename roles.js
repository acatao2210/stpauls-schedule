// ---------------------------------------------------------------------------
// roles.js — the ministry roles this parish schedules, in one place.
//
// This list was previously copy-pasted into admin.js, schedule.js and
// checklist.js with a "keep these in sync" comment, which is the kind of
// thing that holds until the day it doesn't: adding a fourth role would have
// shown it on the admin page while the public schedule and the Sunday
// checklist silently ignored it.
//
// Order matters. It's the order roles appear as columns on the schedule, as
// sections on the checklist, and as rows in the admin table.
// ---------------------------------------------------------------------------

export const ROLE_LIST = ["Lector", "Extraordinary Minister", "Collector"];

// How many people are needed per role at a single Mass. Drives the number of
// slots auto-assign tries to fill and the numbered lector rows on the public
// schedule. Adjust if staffing needs change — nothing else needs touching.
export const ROLE_SLOTS = {
  Lector: 2,
  "Extraordinary Minister": 2,
  Collector: 1,
};

// Roles exempt from the "don't put the same person on back-to-back Sundays"
// fairness rule during auto-assign. Collector is exempt to match how this
// parish's other scheduling tools treat it.
export const ROTATION_EXEMPT_ROLES = new Set(["Collector"]);

// ---------------------------------------------------------------------------
// Per-date roles
//
// Most Sundays use the three roles above. The Triduum doesn't: the Easter
// Vigil wants seven readers and candle bearers, Good Friday has no collection
// at all. So a week may carry its own `roles` array, which REPLACES the
// standard set for that date rather than extending it — otherwise there'd be
// no way to drop Collector from a day that has no collection.
//
//   week.roles = [{ name: "Lector", slots: 7 }, { name: "Candle Bearer", slots: 2 }]
//
// A week without that field behaves exactly as it always has, so every
// existing date keeps working untouched. Everything that used to iterate
// ROLE_LIST should call rolesForWeek() instead.
//
// The array is a *snapshot* taken when a template is applied, not a reference
// to it. Editing the "Easter Vigil" template next year must not silently
// rewrite what happened at last year's Vigil.
// ---------------------------------------------------------------------------

/** The standard set, in the shape rolesForWeek returns. */
export function defaultRoles() {
  return ROLE_LIST.map((name) => ({ name, slots: ROLE_SLOTS[name] || 1 }));
}

/**
 * The roles that apply to one week, as [{ name, slots }].
 * Falls back to the standard set for any week without its own.
 */
export function rolesForWeek(week) {
  const custom = week?.roles;
  if (!Array.isArray(custom) || custom.length === 0) return defaultRoles();

  const seen = new Set();
  const out = [];
  for (const entry of custom) {
    // Tolerate a bare string as well as {name, slots} — hand-edited data
    // and older template shapes shouldn't blow up a whole page.
    const name = typeof entry === "string" ? entry : entry?.name;
    if (!name || typeof name !== "string") continue;
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue; // duplicates would double-count
    seen.add(trimmed);
    const rawSlots = typeof entry === "string" ? undefined : entry?.slots;
    const slots = Number.isInteger(rawSlots) && rawSlots > 0 ? rawSlots : 1;
    out.push({ name: trimmed, slots });
  }
  return out.length ? out : defaultRoles();
}

/** Just the role names for a week, in order. */
export function roleNamesForWeek(week) {
  return rolesForWeek(week).map((r) => r.name);
}

/** How many people this week needs in a given role; 0 if the role doesn't apply. */
export function slotsForRole(week, roleName) {
  const found = rolesForWeek(week).find((r) => r.name === roleName);
  return found ? found.slots : 0;
}

/** Whether a week departs from the standard set — drives the "Custom" badge. */
export function hasCustomRoles(week) {
  return Array.isArray(week?.roles) && week.roles.length > 0;
}

/**
 * Every role used across a set of weeks, standard ones first and in their
 * usual order, then any extras in the order they first appear. The admin
 * schedule table needs one row per role across a whole month, and a month
 * containing Holy Week has more roles than a normal one.
 */
export function unionOfRoles(weeks) {
  const ordered = [];
  const seen = new Set();
  for (const name of ROLE_LIST) {
    if (weeks.some((w) => roleNamesForWeek(w).includes(name))) {
      ordered.push(name);
      seen.add(name);
    }
  }
  for (const week of weeks) {
    for (const name of roleNamesForWeek(week)) {
      if (!seen.has(name)) {
        ordered.push(name);
        seen.add(name);
      }
    }
  }
  return ordered;
}
