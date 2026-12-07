import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ALLOWED_ADMIN_EMAILS, isAllowedAdmin, adminErrorHint } from "../admins.js";

describe("isAllowedAdmin", () => {
  const known = ALLOWED_ADMIN_EMAILS[0];

  test("the list isn't empty (an empty list locks everyone out)", () => {
    assert.ok(ALLOWED_ADMIN_EMAILS.length > 0);
  });

  test("accepts an exact match", () => {
    assert.equal(isAllowedAdmin(known), true);
  });

  test("ignores casing — Google can return a different case than was typed", () => {
    assert.equal(isAllowedAdmin(known.toUpperCase()), true);
    assert.equal(isAllowedAdmin(known.toLowerCase()), true);
  });

  test("ignores surrounding whitespace", () => {
    assert.equal(isAllowedAdmin(`  ${known}  `), true);
  });

  test("rejects anyone else", () => {
    assert.equal(isAllowedAdmin("someone.else@gmail.com"), false);
  });

  test("rejects missing input rather than throwing", () => {
    for (const bad of ["", null, undefined]) {
      assert.equal(isAllowedAdmin(bad), false, `expected false for ${JSON.stringify(bad)}`);
    }
  });

  test("doesn't match on a substring", () => {
    // "evil-acatao2210@gmail.com.attacker.test" must not pass.
    assert.equal(isAllowedAdmin(`evil-${known}.attacker.test`), false);
  });
});

describe("adminErrorHint — detecting a stale firestore.rules paste", () => {
  const known = ALLOWED_ADMIN_EMAILS[0];

  // Firestore surfaces denials in several shapes depending on SDK path.
  const denials = [
    { code: "permission-denied", message: "Missing or insufficient permissions." },
    { code: "firestore/permission-denied", message: "" },
    { message: "PERMISSION_DENIED: Missing or insufficient permissions." },
    { message: "permission denied" },
    { message: "7 PERMISSION_DENIED" },
  ];

  for (const [i, err] of denials.entries()) {
    test(`recognises denial shape ${i + 1}`, () => {
      assert.notEqual(adminErrorHint(err, known), "");
    });
  }

  test("on the client list + denied names the rules as the likely cause", () => {
    const hint = adminErrorHint(denials[0], known);
    assert.match(hint, /firestore\.rules/);
    assert.match(hint, /re-paste/i);
    assert.ok(hint.includes(known));
  });

  test("not on the client list + denied says so instead", () => {
    const hint = adminErrorHint(denials[0], "stranger@example.com");
    assert.match(hint, /isn't authorized/);
    assert.doesNotMatch(hint, /firestore\.rules/);
  });

  test("passes unrelated errors through untouched", () => {
    const unrelated = [
      { code: "unavailable", message: "Backend unreachable" },
      { code: "deadline-exceeded", message: "timeout" },
      { message: "Failed to fetch" },
    ];
    for (const err of unrelated) {
      assert.equal(adminErrorHint(err, known), "", `should be empty for ${JSON.stringify(err)}`);
    }
  });

  test("survives a missing or malformed error object", () => {
    assert.equal(adminErrorHint(null, known), "");
    assert.equal(adminErrorHint(undefined, known), "");
    assert.equal(adminErrorHint({}, known), "");
  });

  test("handles a denial with no signed-in email", () => {
    const hint = adminErrorHint(denials[0], undefined);
    assert.notEqual(hint, "");
    assert.match(hint, /this account/);
  });
});
