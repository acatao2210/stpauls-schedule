import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ROLE_LIST, ROLE_SLOTS, ROTATION_EXEMPT_ROLES } from "../roles.js";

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
