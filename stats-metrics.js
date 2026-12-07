import { ROLE_LIST, ROLE_SLOTS, rolesForWeek, roleNamesForWeek } from "./roles.js";

// ---------------------------------------------------------------------------
// Metrics
//
// The subtle one is the selection rate. Its denominator is not simply "dates
// you said yes to" — it's "dates you said yes to that were actually
// scheduled". A month nobody got round to assigning would otherwise punish
// everyone who offered to serve in it, which would read as unfairness that
// never happened.
// ---------------------------------------------------------------------------
export function computeStats({ roster, monthsInRange, weeksByMonth, schedules, responses }) {
  // Per-date roles: a Triduum liturgy has its own set, so the role a person
  // served in may not be one of the standard three. weeksByMonth is optional
  // — without it every date falls back to the standard roles, which is what
  // happens for callers that don't track weeks.
  const weekFor = (date) => {
    const weeks = weeksByMonth?.get?.(date.slice(0, 7));
    return (Array.isArray(weeks) ? weeks.find((w) => w.date === date) : null) || {};
  };
  const stats = new Map(); // name -> record

  const blank = (name, onRoster, qualified) => ({
    name,
    onRoster,
    // Which roles this person can actually serve. Without this, a
    // Collector-only volunteer shows "Lector 0" — visually identical to a
    // lector being passed over every week, which is the opposite conclusion.
    qualified,
    // Seeded with the standard roles; custom ones are added on first sight.
    byRole: Object.fromEntries(ROLE_LIST.map((r) => [r, 0])),
    assignments: 0,
    saidYes: 0,
    saidNo: 0,
    datesAsked: 0,       // dates put to them across the forms they returned
    schedulableYes: 0,   // yes-dates in months that actually have a schedule
    assignedWhenYes: 0,
    assignedWithoutYes: 0,
    expected: 0,         // assignments an even split would have given them
    submissions: 0,
    perMonth: new Map(),
  });

  // A roster entry with no roles recorded is treated as able to serve any of
  // them — "unknown" shouldn't silently exclude someone from the fair-share
  // maths and make them look neglected.
  const rosterByName = new Map(roster.map((p) => [p.name, p]));
  const qualifiedFor = (name) => {
    const roles = rosterByName.get(name)?.roles;
    return new Set(Array.isArray(roles) && roles.length ? roles : ROLE_LIST);
  };

  const ensure = (name, onRoster = false) => {
    if (!stats.has(name)) stats.set(name, blank(name, onRoster, qualifiedFor(name)));
    const rec = stats.get(name);
    if (onRoster) rec.onRoster = true;
    return rec;
  };

  for (const person of roster) ensure(person.name, true);

  const monthSet = new Set(monthsInRange);
  const monthHasSchedule = new Map(
    monthsInRange.map((m) => [m, Boolean(schedules.get(m))])
  );

  const perMonthEntry = (rec, month) => {
    if (!rec.perMonth.has(month)) {
      rec.perMonth.set(month, {
        submitted: false,
        yes: 0,
        no: 0,
        asked: 0,
        assignments: Object.fromEntries(ROLE_LIST.map((r) => [r, 0])),
      });
    }
    return rec.perMonth.get(month);
  };

  // --- assignments + coverage ---------------------------------------------
  // Coverage counts slots that were meant to be filled against ones that
  // were. "Short a lector nine times this year" is the number that actually
  // changes behaviour, and it was missing entirely.
  const assignedDates = new Map();
  const coverage = {
    intended: 0,
    filled: 0,
    byRole: Object.fromEntries(ROLE_LIST.map((r) => [r, { intended: 0, filled: 0 }])),
    datesScheduled: 0,
  };

  for (const month of monthsInRange) {
    const sched = schedules.get(month);
    if (!sched) continue;
    for (const [date, day] of Object.entries(sched)) {
      coverage.datesScheduled += 1;
      // The week's own roles, plus any role the stored data actually uses.
      // Without the second half, an assignment under a role the week no
      // longer declares — a changed template, or a missing weeksByMonth —
      // would vanish from the stats entirely rather than being counted.
      const declared = rolesForWeek(weekFor(date));
      const declaredNames = new Set(declared.map((r) => r.name));
      const dayRoles = [
        ...declared,
        ...Object.keys(day || {})
          .filter((r) => !declaredNames.has(r) && Array.isArray(day[r]))
          .map((r) => ({ name: r, slots: day[r].length })),
      ];

      for (const { name: role, slots: needed } of dayRoles) {
        const slots = Array.isArray(day?.[role]) ? day[role] : [];
        // Intended is what the liturgy calls for, unless more people were
        // actually slotted in.
        const intended = Math.max(needed, slots.length);
        if (!(role in coverage.byRole)) coverage.byRole[role] = { intended: 0, filled: 0 };
        const filled = slots.filter(Boolean).length;
        coverage.intended += intended;
        coverage.filled += filled;
        coverage.byRole[role].intended += intended;
        coverage.byRole[role].filled += filled;

        for (const name of slots.filter(Boolean)) {
          const rec = ensure(name);
          if (!(role in rec.byRole)) rec.byRole[role] = 0;
          rec.byRole[role] += 1;
          rec.assignments += 1;
          const pm = perMonthEntry(rec, month);
          if (!(role in pm.assignments)) pm.assignments[role] = 0;
          pm.assignments[role] += 1;
          if (!assignedDates.has(name)) assignedDates.set(name, new Set());
          assignedDates.get(name).add(date);
        }
      }
    }
  }
  coverage.unfilled = coverage.intended - coverage.filled;

  // --- availability --------------------------------------------------------
  let unlinked = 0;
  const yesByDate = new Map(); // date -> Set(names who offered)

  for (const resp of responses) {
    if (!monthSet.has(resp.month)) continue;
    if (!resp.linkedRosterName) {
      unlinked += 1;
      continue;
    }
    const name = resp.linkedRosterName;
    const rec = ensure(name);
    const entry = perMonthEntry(rec, resp.month);
    if (!entry.submitted) {
      entry.submitted = true;
      rec.submissions += 1;
    }

    const items = resp.responses || [];
    // Denominator for the availability rate: the dates actually put to this
    // person on the forms they returned. Using every date in the window
    // instead would make anyone who joined recently, or who missed a month,
    // look unavailable rather than absent — two different problems.
    rec.datesAsked += items.length;
    entry.asked += items.length;

    for (const item of items) {
      if (item.status === "yes") {
        rec.saidYes += 1;
        entry.yes += 1;
        if (!yesByDate.has(item.date)) yesByDate.set(item.date, new Set());
        yesByDate.get(item.date).add(name);
        if (monthHasSchedule.get(resp.month)) {
          rec.schedulableYes += 1;
          if (assignedDates.get(name)?.has(item.date)) rec.assignedWhenYes += 1;
        }
      } else if (item.status === "no") {
        rec.saidNo += 1;
        entry.no += 1;
      }
    }
  }

  // --- expected share ------------------------------------------------------
  // On each scheduled date, the slots for a role are split evenly among the
  // people who were both qualified for it and available. Summing that gives
  // what an unbiased scheduler would have handed each person, so actual minus
  // expected reads directly as over- or under-use — rather than leaving the
  // arithmetic to whoever is scanning twenty rows.
  for (const month of monthsInRange) {
    const sched = schedules.get(month);
    if (!sched) continue;
    for (const [date, day] of Object.entries(sched)) {
      const offered = yesByDate.get(date);
      if (!offered || !offered.size) continue;
      for (const { name: role, slots: needed } of rolesForWeek(weekFor(date))) {
        const slots = Array.isArray(day?.[role]) ? day[role] : [];
        const intended = Math.max(needed, slots.length);
        // Nobody's roster entry lists "Candle Bearer", so a one-off role has
        // no qualification data and is left out of the fair-share maths
        // rather than being split among everyone who happened to be free.
        if (!ROLE_LIST.includes(role)) continue;
        const eligible = [...offered].filter((n) => stats.get(n)?.qualified.has(role));
        if (!eligible.length) continue;
        const share = intended / eligible.length;
        for (const n of eligible) stats.get(n).expected += share;
      }
    }
  }

  // --- assigned without having offered -------------------------------------
  // Either slotted in by hand, or they never submitted that month. A lot of
  // these means the rota isn't really being driven by volunteered
  // availability, which changes how you read every other number here.
  for (const [name, dates] of assignedDates) {
    const rec = stats.get(name);
    for (const d of dates) {
      if (!yesByDate.get(d)?.has(name)) rec.assignedWithoutYes += 1;
    }
  }

  return { stats, unlinked, monthsOpen: monthsInRange.length, coverage };
}
