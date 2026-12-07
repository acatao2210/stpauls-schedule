import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  ROLE_LIST,
  ROLE_SLOTS,
  ROTATION_EXEMPT_ROLES,
  defaultRoles,
  rolesForWeek,
  roleNamesForWeek,
  slotsForRole,
  hasCustomRoles,
  unionOfRoles,
} from "../roles.js";

// These look trivial, but ROLE_LIST was duplicated across four files until
// recently and the failure mode was silent: a role added in one place and
// missed in another simply didn't appear on the public schedule. These
// assertions are the guard rail that duplication lacked.
describe("role configuration", () => {
  test("the list isn't empty and has no duplicates", () => {
    assert.ok(ROLE_LIST.length > 0);
    assert.equal(new Set(ROLE_LIST).size, ROLE_LIST.length, "duplicate role in ROLE_LIST");
  });

  test("every role has a slot count", () => {
    for (const role of ROLE_LIST) {
      assert.ok(role in ROLE_SLOTS, `${role} has no entry in ROLE_SLOTS`);
      assert.ok(Number.isInteger(ROLE_SLOTS[role]), `${role} slot count isn't an integer`);
      assert.ok(ROLE_SLOTS[role] >= 1, `${role} needs at least one slot`);
    }
  });

  test("ROLE_SLOTS has no entries for roles that don't exist", () => {
    for (const role of Object.keys(ROLE_SLOTS)) {
      assert.ok(ROLE_LIST.includes(role), `ROLE_SLOTS has "${role}", missing from ROLE_LIST`);
    }
  });

  test("rotation exemptions refer to real roles", () => {
    for (const role of ROTATION_EXEMPT_ROLES) {
      assert.ok(ROLE_LIST.includes(role), `ROTATION_EXEMPT_ROLES has "${role}", missing from ROLE_LIST`);
    }
  });

  test("Lector is present — several pages special-case it by name", () => {
    // schedule.js numbers lector slots 1st/2nd, and checklist.js flags an
    // unfilled lector slot as a gap. Renaming the role would break both
    // silently, so pin the name here.
    assert.ok(ROLE_LIST.includes("Lector"));
    assert.ok(ROLE_SLOTS["Lector"] >= 2, "the 1st/2nd reader distinction needs 2+ slots");
  });
});

// ---------------------------------------------------------------------------
// Per-date roles. The Triduum needs its own role sets — seven readers at the
// Vigil, no collection on Good Friday — without disturbing the ~99% of dates
// that use the standard three.
// ---------------------------------------------------------------------------
describe("rolesForWeek", () => {
  test("a week with no roles field gets the standard set", () => {
    assert.deepEqual(rolesForWeek({ date: "2026-08-02" }), defaultRoles());
    assert.deepEqual(rolesForWeek(undefined), defaultRoles());
    assert.deepEqual(rolesForWeek({}), defaultRoles());
  });

  test("an empty roles array falls back rather than showing no roles at all", () => {
    // A date with zero roles would render as a blank column everywhere,
    // which looks like a bug rather than a choice.
    assert.deepEqual(rolesForWeek({ roles: [] }), defaultRoles());
  });

  test("custom roles REPLACE the standard set", () => {
    // Good Friday has no collection; the Collector must actually disappear.
    const week = { roles: [{ name: "Lector", slots: 2 }, { name: "Cross Bearer", slots: 2 }] };
    assert.deepEqual(roleNamesForWeek(week), ["Lector", "Cross Bearer"]);
    assert.ok(!roleNamesForWeek(week).includes("Collector"));
  });

  test("slot counts come from the custom entry", () => {
    const vigil = { roles: [{ name: "Lector", slots: 7 }, { name: "Candle Bearer", slots: 2 }] };
    assert.equal(slotsForRole(vigil, "Lector"), 7);
    assert.equal(slotsForRole(vigil, "Candle Bearer"), 2);
  });

  test("a role that doesn't apply to the week has zero slots", () => {
    const goodFriday = { roles: [{ name: "Lector", slots: 2 }] };
    assert.equal(slotsForRole(goodFriday, "Collector"), 0);
  });

  test("standard weeks still report their configured slot counts", () => {
    const ordinary = { date: "2026-08-02" };
    assert.equal(slotsForRole(ordinary, "Lector"), ROLE_SLOTS["Lector"]);
    assert.equal(slotsForRole(ordinary, "Collector"), ROLE_SLOTS["Collector"]);
  });
});

describe("rolesForWeek — tolerating messy data", () => {
  test("accepts bare strings as well as objects", () => {
    assert.deepEqual(rolesForWeek({ roles: ["Thurifer"] }), [{ name: "Thurifer", slots: 1 }]);
  });

  test("defaults a missing or invalid slot count to 1", () => {
    for (const slots of [undefined, null, 0, -3, 2.5, "two"]) {
      const [role] = rolesForWeek({ roles: [{ name: "Thurifer", slots }] });
      assert.equal(role.slots, 1, `slots=${JSON.stringify(slots)} should fall back to 1`);
    }
  });

  test("drops entries with no usable name instead of throwing", () => {
    const week = { roles: [{ name: "Lector", slots: 2 }, { slots: 3 }, { name: "   " }, null] };
    assert.deepEqual(roleNamesForWeek(week), ["Lector"]);
  });

  test("de-duplicates repeated roles, which would otherwise double-count", () => {
    const week = { roles: [{ name: "Lector", slots: 2 }, { name: "Lector", slots: 5 }] };
    assert.deepEqual(roleNamesForWeek(week), ["Lector"]);
    assert.equal(slotsForRole(week, "Lector"), 2, "first entry wins");
  });

  test("trims whitespace around names", () => {
    assert.deepEqual(roleNamesForWeek({ roles: ["  Thurifer  "] }), ["Thurifer"]);
  });

  test("a roles array of only junk falls back to the standard set", () => {
    assert.deepEqual(rolesForWeek({ roles: [null, {}, "  "] }), defaultRoles());
  });
});

describe("hasCustomRoles", () => {
  test("true only when the week really carries its own roles", () => {
    assert.equal(hasCustomRoles({ roles: [{ name: "Thurifer" }] }), true);
    assert.equal(hasCustomRoles({ roles: [] }), false);
    assert.equal(hasCustomRoles({}), false);
    assert.equal(hasCustomRoles(undefined), false);
  });
});

describe("unionOfRoles", () => {
  test("standard roles keep their usual order, extras follow", () => {
    const weeks = [
      { date: "2027-03-28" },                                      // standard
      { date: "2027-03-26", roles: [{ name: "Lector", slots: 2 }, { name: "Cross Bearer", slots: 2 }] },
    ];
    assert.deepEqual(unionOfRoles(weeks), [
      ...ROLE_LIST, "Cross Bearer",
    ]);
  });

  test("a month of only standard weeks yields exactly the standard list", () => {
    assert.deepEqual(unionOfRoles([{ date: "a" }, { date: "b" }]), ROLE_LIST);
  });

  test("omits a standard role no week in the month uses", () => {
    // A Holy Week month where every day is custom and none has a Collector.
    const weeks = [
      { roles: [{ name: "Lector", slots: 2 }] },
      { roles: [{ name: "Lector", slots: 7 }, { name: "Candle Bearer", slots: 2 }] },
    ];
    const union = unionOfRoles(weeks);
    assert.deepEqual(union, ["Lector", "Candle Bearer"]);
    assert.ok(!union.includes("Collector"));
  });

  test("never repeats a role", () => {
    const weeks = [
      { roles: [{ name: "Thurifer" }] },
      { roles: [{ name: "Thurifer" }] },
      { date: "standard" },
    ];
    const union = unionOfRoles(weeks);
    assert.equal(new Set(union).size, union.length);
  });

  test("handles an empty month", () => {
    assert.deepEqual(unionOfRoles([]), []);
  });
});
