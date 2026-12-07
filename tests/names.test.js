import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildDisplayNames, displayName } from "../names.js";

const show = (pool) => {
  const map = buildDisplayNames(pool);
  return Object.fromEntries(pool.map((n) => [n, displayName(map, n)]));
};

describe("buildDisplayNames — the escalation rule", () => {
  test("unique first names stay first names", () => {
    assert.deepEqual(show(["Amy Chen", "Robin Hall", "Sean Doyle"]), {
      "Amy Chen": "Amy",
      "Robin Hall": "Robin",
      "Sean Doyle": "Sean",
    });
  });

  test("a shared first name escalates to a last initial", () => {
    assert.deepEqual(show(["John Smith", "John Baker", "Amy Chen"]), {
      "John Smith": "John S",
      "John Baker": "John B",
      "Amy Chen": "Amy",
    });
  });

  test("a shared last initial escalates to full names", () => {
    assert.deepEqual(show(["John Smith", "John Sanders", "Amy Chen"]), {
      "John Smith": "John Smith",
      "John Sanders": "John Sanders",
      "Amy Chen": "Amy",
    });
  });

  test("escalates per person, not per group", () => {
    // Only the two colliding on "S" need full names; John Baker stays short.
    assert.deepEqual(show(["John Smith", "John Sanders", "John Baker"]), {
      "John Smith": "John Smith",
      "John Sanders": "John Sanders",
      "John Baker": "John B",
    });
  });
});

describe("buildDisplayNames — awkward inputs", () => {
  test("is case-insensitive when detecting collisions", () => {
    const out = show(["john smith", "John Baker"]);
    assert.equal(out["john smith"], "john s");
    assert.equal(out["John Baker"], "John B");
  });

  test("a single-word name has nothing to escalate to", () => {
    assert.deepEqual(show(["Cher", "Amy Chen"]), { Cher: "Cher", "Amy Chen": "Amy" });
  });

  test("a single-word name colliding with a full name keeps what it has", () => {
    const out = show(["Amy", "Amy Chen"]);
    assert.equal(out["Amy"], "Amy");
    assert.equal(out["Amy Chen"], "Amy C");
  });

  test("middle names are dropped, not initialled", () => {
    assert.deepEqual(show(["Mary Ann Smith", "Mary Jones"]), {
      "Mary Ann Smith": "Mary S",
      "Mary Jones": "Mary J",
    });
  });

  test("duplicates in the pool don't affect the outcome", () => {
    const map = buildDisplayNames(["Amy Chen", "Amy Chen", "Robin Hall"]);
    assert.equal(displayName(map, "Amy Chen"), "Amy");
    assert.equal(displayName(map, "Robin Hall"), "Robin");
  });

  test("empty and falsy entries are ignored", () => {
    const map = buildDisplayNames(["Amy Chen", "", null, undefined]);
    assert.equal(displayName(map, "Amy Chen"), "Amy");
  });

  test("extra whitespace doesn't create a phantom collision", () => {
    const map = buildDisplayNames(["  Amy Chen  "]);
    assert.equal(displayName(map, "  Amy Chen  "), "Amy");
  });
});

describe("displayName — lookup", () => {
  test("falls back to the bare first name for someone not in the pool", () => {
    const map = buildDisplayNames(["Amy Chen"]);
    assert.equal(displayName(map, "Zoe Unknown"), "Zoe");
  });

  test("returns empty string for no name", () => {
    const map = buildDisplayNames([]);
    assert.equal(displayName(map, ""), "");
    assert.equal(displayName(map, null), "");
    assert.equal(displayName(map, undefined), "");
  });
});

describe("buildDisplayNames — the property that matters", () => {
  test("no two different people ever share a display name", () => {
    // This is the whole point of the escalation: the schedule and the email
    // must never address two people identically.
    const pools = [
      ["John Smith", "John Sanders", "John Baker", "Amy Chen", "Amy Carter"],
      ["Mary Ann Smith", "Mary Jones", "Mary Smith"],
      ["Amy", "Amy Chen", "Amy Carter"],
      ["Bob", "Bob"],
    ];
    for (const pool of pools) {
      const map = buildDisplayNames(pool);
      const seen = new Map();
      for (const full of new Set(pool.filter(Boolean))) {
        const shown = displayName(map, full);
        if (seen.has(shown)) {
          assert.fail(
            `"${shown}" is used for both "${seen.get(shown)}" and "${full}" in [${pool.join(", ")}]`
          );
        }
        seen.set(shown, full);
      }
    }
  });
});
