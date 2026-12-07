import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { computeStats } from "../stats-metrics.js";

// A scenario small enough to verify entirely by hand.
//
//   2026-07 has a schedule; 2026-08 does NOT (nobody assigned it yet).
//   07-05: Lector [Amy, -]           EM [John]   Collector []
//   07-12: Lector [Amy, John]        EM []       Collector [Ex Member]
//
// Roles: Amy=Lector, John=Lector+EM, Never=Lector, Colin=Collector.
function scenario(overrides = {}) {
  return {
    roster: [
      { name: "Amy Chen", roles: ["Lector"] },
      { name: "John Smith", roles: ["Lector", "Extraordinary Minister"] },
      { name: "Never Serves", roles: ["Lector"] },
      { name: "Colin Only", roles: ["Collector"] },
    ],
    monthsInRange: ["2026-07", "2026-08"],
    schedules: new Map([
      ["2026-07", {
        "2026-07-05": { Lector: ["Amy Chen", null], "Extraordinary Minister": ["John Smith"], Collector: [] },
        "2026-07-12": { Lector: ["Amy Chen", "John Smith"], "Extraordinary Minister": [], Collector: ["Ex Member"] },
      }],
    ]),
    responses: [
      { month: "2026-07", linkedRosterName: "Amy Chen", responses: [
        { date: "2026-07-05", status: "yes" }, { date: "2026-07-12", status: "yes" }] },
      { month: "2026-08", linkedRosterName: "Amy Chen", responses: [
        { date: "2026-08-02", status: "yes" }, { date: "2026-08-09", status: "yes" }] },
      { month: "2026-07", linkedRosterName: "John Smith", responses: [
        { date: "2026-07-05", status: "no" }, { date: "2026-07-12", status: "yes" }] },
      { month: "2026-07", linkedRosterName: "Never Serves", responses: [
        { date: "2026-07-05", status: "yes" }, { date: "2026-07-12", status: "yes" }] },
      { month: "2026-07", linkedRosterName: "Colin Only", responses: [
        { date: "2026-07-05", status: "yes" }, { date: "2026-07-12", status: "yes" }] },
      { month: "2026-07", linkedRosterName: "", responses: [{ date: "2026-07-05", status: "yes" }] },
    ],
    ...overrides,
  };
}

const run = (o) => computeStats(scenario(o));
const near = (actual, expected, msg) =>
  assert.ok(Math.abs(actual - expected) < 0.001, `${msg}: expected ~${expected}, got ${actual}`);

describe("assignments", () => {
  test("counts per role and in total", () => {
    const { stats } = run();
    const amy = stats.get("Amy Chen");
    assert.equal(amy.byRole["Lector"], 2);
    assert.equal(amy.assignments, 2);

    const john = stats.get("John Smith");
    assert.equal(john.byRole["Lector"], 1);
    assert.equal(john.byRole["Extraordinary Minister"], 1);
    assert.equal(john.assignments, 2);
  });

  test("someone never scheduled still gets a row", () => {
    const { stats } = run();
    assert.equal(stats.get("Never Serves").assignments, 0);
  });

  test("a name in the schedule but not on the roster is flagged", () => {
    const { stats } = run();
    const ex = stats.get("Ex Member");
    assert.ok(ex, "expected a row for the off-roster name");
    assert.equal(ex.onRoster, false);
    assert.equal(ex.assignments, 1);
  });

  test("roster members are marked as on-roster", () => {
    const { stats } = run();
    for (const n of ["Amy Chen", "John Smith", "Never Serves", "Colin Only"]) {
      assert.equal(stats.get(n).onRoster, true, `${n} should be onRoster`);
    }
  });
});

describe("qualified roles", () => {
  test("a person's roles come from the roster", () => {
    const { stats } = run();
    assert.deepEqual([...stats.get("Colin Only").qualified], ["Collector"]);
    assert.deepEqual([...stats.get("Amy Chen").qualified], ["Lector"]);
  });

  test("a roster entry with no roles is treated as able to serve any", () => {
    // "Unknown" must not silently exclude someone from the fairness maths
    // and make them look neglected.
    const { stats } = run({
      roster: [{ name: "Amy Chen" }, { name: "John Smith", roles: [] }],
    });
    assert.equal(stats.get("Amy Chen").qualified.size, 3);
    assert.equal(stats.get("John Smith").qualified.size, 3);
  });
});

describe("availability", () => {
  test("counts yes and no, and how many dates were put to them", () => {
    const { stats } = run();
    const amy = stats.get("Amy Chen");
    assert.equal(amy.saidYes, 4);   // 2 in July + 2 in August
    assert.equal(amy.datesAsked, 4);
    assert.equal(amy.saidNo, 0);

    const john = stats.get("John Smith");
    assert.equal(john.saidYes, 1);
    assert.equal(john.saidNo, 1);
    assert.equal(john.datesAsked, 2);
  });

  test("counts one submission per month even if two forms arrive", () => {
    const base = scenario();
    base.responses.push({
      month: "2026-07", linkedRosterName: "Amy Chen",
      responses: [{ date: "2026-07-05", status: "yes" }],
    });
    const { stats } = computeStats(base);
    assert.equal(stats.get("Amy Chen").submissions, 2, "July + August, not three");
  });

  test("unlinked submissions are counted but not attributed", () => {
    const { unlinked, stats } = run();
    assert.equal(unlinked, 1);
    // The unlinked yes must not inflate anyone's numbers.
    const total = [...stats.values()].reduce((n, r) => n + r.saidYes, 0);
    assert.equal(total, 4 + 1 + 2 + 2, "Amy 4 + John 1 + Never 2 + Colin 2");
  });
});

describe("selection rate — the denominator that matters", () => {
  test("only counts offers in months that actually have a schedule", () => {
    // Amy offered 4 dates, but August was never scheduled. Measuring her
    // against all 4 would show 50% — unfairness that never happened.
    const { stats } = run();
    const amy = stats.get("Amy Chen");
    assert.equal(amy.saidYes, 4);
    assert.equal(amy.schedulableYes, 2, "August offers aren't schedulable");
    assert.equal(amy.assignedWhenYes, 2);
    near(amy.assignedWhenYes / amy.schedulableYes, 1.0, "Amy's selection rate");
  });

  test("a volunteer never picked scores zero, not undefined", () => {
    const { stats } = run();
    const never = stats.get("Never Serves");
    assert.equal(never.schedulableYes, 2);
    assert.equal(never.assignedWhenYes, 0);
    near(never.assignedWhenYes / never.schedulableYes, 0, "Never's selection rate");
  });

  test("someone who never offered has no rate to compute", () => {
    const { stats } = run();
    assert.equal(stats.get("Ex Member").schedulableYes, 0);
  });
});

describe("assigned without having offered", () => {
  test("counts dates someone was scheduled for but hadn't said yes to", () => {
    const { stats } = run();
    // John said NO to 07-05 and was scheduled as EM anyway.
    assert.equal(stats.get("John Smith").assignedWithoutYes, 1);
    // Ex Member never submitted at all.
    assert.equal(stats.get("Ex Member").assignedWithoutYes, 1);
    // Amy offered every date she served.
    assert.equal(stats.get("Amy Chen").assignedWithoutYes, 0);
  });
});

describe("expected share", () => {
  test("splits each role's slots among available, qualified people", () => {
    const { stats } = run();
    // 07-05 Lector: 2 slots; offered+qualified = Amy, Never  -> 1.0 each
    //       (John said no; Colin isn't a lector)
    // 07-12 Lector: 2 slots; offered+qualified = Amy, John, Never -> 0.667 each
    near(stats.get("Amy Chen").expected, 1 + 2 / 3, "Amy expected");
    near(stats.get("Never Serves").expected, 1 + 2 / 3, "Never expected");
  });

  test("a sole qualified volunteer is owed the whole role", () => {
    // Colin is the only Collector and offered both dates: 1 slot x 2 dates.
    const { stats } = run();
    near(stats.get("Colin Only").expected, 2.0, "Colin expected");
    assert.equal(stats.get("Colin Only").assignments, 0);
    near(stats.get("Colin Only").assignments - stats.get("Colin Only").expected, -2.0, "Colin diff");
  });

  test("the most under-used person is the one with the lowest difference", () => {
    const { stats } = run();
    const ranked = [...stats.values()]
      .map((r) => [r.name, r.assignments - r.expected])
      .sort((a, b) => a[1] - b[1]);
    assert.equal(ranked[0][0], "Colin Only", "Colin should rank as most under-used");
    assert.equal(ranked[1][0], "Never Serves");
  });

  test("ignores roles a person isn't qualified for", () => {
    const { stats } = run();
    // Colin offered both dates but is only a Collector, so none of the
    // Lector or EM slots count toward his expectation.
    near(stats.get("Colin Only").expected, 2.0, "Collector slots only");
  });

  test("nobody available for a role means nobody is owed it", () => {
    const { stats } = computeStats(scenario({ responses: [] }));
    for (const rec of stats.values()) {
      assert.equal(rec.expected, 0, `${rec.name} should expect nothing with no availability`);
    }
  });
});

describe("coverage", () => {
  test("counts intended vs filled slots per role", () => {
    const { coverage } = run();
    // 2 dates x (Lector 2 + EM 2 + Collector 1) = 10 intended
    assert.equal(coverage.intended, 10);
    assert.equal(coverage.datesScheduled, 2);
    assert.deepEqual(coverage.byRole["Lector"], { intended: 4, filled: 3 });
    assert.deepEqual(coverage.byRole["Extraordinary Minister"], { intended: 4, filled: 1 });
    assert.deepEqual(coverage.byRole["Collector"], { intended: 2, filled: 1 });
    assert.equal(coverage.filled, 5);
    assert.equal(coverage.unfilled, 5);
  });

  test("an over-filled role raises the intended count rather than going negative", () => {
    // If three people were slotted into a 2-slot role, intended becomes 3.
    const { coverage } = computeStats(scenario({
      schedules: new Map([["2026-07", {
        "2026-07-05": { Lector: ["A", "B", "C"] },
      }]]),
      monthsInRange: ["2026-07"],
    }));
    assert.equal(coverage.byRole["Lector"].intended, 3);
    assert.equal(coverage.byRole["Lector"].filled, 3);
    assert.ok(coverage.unfilled >= 0, "unfilled must never go negative");
  });

  test("months with no schedule contribute nothing to coverage", () => {
    const { coverage } = computeStats(scenario({ schedules: new Map() }));
    assert.equal(coverage.intended, 0);
    assert.equal(coverage.filled, 0);
    assert.equal(coverage.datesScheduled, 0);
  });
});

describe("range filtering", () => {
  test("ignores responses from outside the selected months", () => {
    const base = scenario();
    base.responses.push({
      month: "2025-01", linkedRosterName: "Amy Chen",
      responses: [{ date: "2025-01-05", status: "yes" }],
    });
    const { stats } = computeStats(base);
    assert.equal(stats.get("Amy Chen").saidYes, 4, "the 2025 yes must not be counted");
  });

  test("reports how many months were in range", () => {
    const { monthsOpen } = run();
    assert.equal(monthsOpen, 2);
  });
});

describe("degenerate inputs", () => {
  test("empty everything doesn't throw", () => {
    const { stats, coverage, unlinked, monthsOpen } = computeStats({
      roster: [], monthsInRange: [], schedules: new Map(), responses: [],
    });
    assert.equal(stats.size, 0);
    assert.equal(coverage.intended, 0);
    assert.equal(unlinked, 0);
    assert.equal(monthsOpen, 0);
  });

  test("a response with no responses array doesn't throw", () => {
    const { stats } = computeStats(scenario({
      responses: [{ month: "2026-07", linkedRosterName: "Amy Chen" }],
    }));
    assert.equal(stats.get("Amy Chen").saidYes, 0);
    assert.equal(stats.get("Amy Chen").submissions, 1);
  });

  test("a schedule day missing a role doesn't throw", () => {
    const { coverage } = computeStats(scenario({
      schedules: new Map([["2026-07", { "2026-07-05": {} }]]),
      monthsInRange: ["2026-07"],
    }));
    // Still counts the configured slots as intended, none filled.
    assert.equal(coverage.filled, 0);
    assert.ok(coverage.intended > 0);
  });
});

// ---------------------------------------------------------------------------
// Per-date roles. A Triduum liturgy has its own role set, which must be
// counted without disturbing the standard dates in the same month.
// ---------------------------------------------------------------------------
describe("custom roles (Triduum)", () => {
  const vigil = () => ({
    roster: [
      { name: "Amy Chen", roles: ["Lector"] },
      { name: "Bart Reed", roles: ["Extraordinary Minister"] },
    ],
    monthsInRange: ["2027-03"],
    weeksByMonth: new Map([["2027-03", [
      { date: "2027-03-28" },  // standard Sunday
      { date: "2027-03-27", roles: [
        { name: "Lector", slots: 3 },
        { name: "Candle Bearer", slots: 2 },
      ] },
    ]]]),
    schedules: new Map([["2027-03", {
      "2027-03-28": { Lector: ["Amy Chen", null], "Extraordinary Minister": ["Bart Reed"], Collector: [] },
      "2027-03-27": { Lector: ["Amy Chen", null, null], "Candle Bearer": ["Bart Reed", null] },
    }]]),
    responses: [
      { month: "2027-03", linkedRosterName: "Amy Chen", responses: [
        { date: "2027-03-27", status: "yes" }, { date: "2027-03-28", status: "yes" }] },
      { month: "2027-03", linkedRosterName: "Bart Reed", responses: [
        { date: "2027-03-27", status: "yes" }, { date: "2027-03-28", status: "yes" }] },
    ],
  });

  test("counts assignments in a role outside the standard three", () => {
    const { stats } = computeStats(vigil());
    assert.equal(stats.get("Bart Reed").byRole["Candle Bearer"], 1);
  });

  test("coverage includes the custom role's slots", () => {
    const { coverage } = computeStats(vigil());
    // Vigil: Lector 3 + Candle Bearer 2 = 5
    // Sunday: Lector 2 + EM 2 + Collector 1 = 5
    assert.equal(coverage.intended, 10);
    assert.deepEqual(coverage.byRole["Candle Bearer"], { intended: 2, filled: 1 });
    // The Vigil's 3 lector slots are counted, not the standard 2.
    assert.equal(coverage.byRole["Lector"].intended, 5, "3 at the Vigil + 2 on Sunday");
  });

  test("a role the custom day drops isn't counted for that day", () => {
    const { coverage } = computeStats(vigil());
    // Only the ordinary Sunday has a Collector.
    assert.equal(coverage.byRole["Collector"].intended, 1);
  });

  test("one-off roles are excluded from the fair-share maths", () => {
    // Nobody's roster lists "Candle Bearer", so there's no qualification
    // data — splitting it among everyone who was free would invent a
    // shortfall that doesn't mean anything.
    const { stats } = computeStats(vigil());
    const bart = stats.get("Bart Reed");
    assert.ok(bart.byRole["Candle Bearer"] > 0, "still counted as an assignment");
    // Bart's expectation comes only from Extraordinary Minister on the
    // ordinary Sunday, not from Candle Bearer.
    assert.ok(bart.expected > 0 && bart.expected <= 2, `unexpected expectation ${bart.expected}`);
  });

  test("falls back to standard roles when weeksByMonth isn't supplied", () => {
    const input = vigil();
    delete input.weeksByMonth;
    const { coverage } = computeStats(input);
    // Every date treated as standard: 2 x (2+2+1) = 10, coincidentally the
    // same total — what matters is that it doesn't throw and Candle Bearer
    // assignments are still counted.
    assert.ok(coverage.intended > 0);
    const { stats } = computeStats(input);
    assert.equal(stats.get("Bart Reed").byRole["Candle Bearer"], 1);
  });
});
