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
