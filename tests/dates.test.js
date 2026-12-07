import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  currentMonthKey,
  recentMonths,
  withoutFutureMonths,
  monthLabel,
  monthLabelShort,
  formatShortDate,
  usccbCodeFor,
  campaignCodeFor,
} from "../dates.js";

describe("month labels", () => {
  test("long form", () => {
    assert.equal(monthLabel("2026-08"), "August 2026");
    assert.equal(monthLabel("2027-01"), "January 2027");
    assert.equal(monthLabel("2027-12"), "December 2027");
  });

  test("short form", () => {
    assert.equal(monthLabelShort("2026-08"), "Aug 2026");
    assert.equal(monthLabelShort("2027-01"), "Jan 2027");
  });

  test("empty input returns empty string rather than 'Invalid Date'", () => {
    for (const bad of ["", null, undefined]) {
      assert.equal(monthLabel(bad), "");
      assert.equal(monthLabelShort(bad), "");
    }
  });
});

describe("formatShortDate", () => {
  test("drops the year and the weekday", () => {
    assert.equal(formatShortDate("2026-08-02"), "Aug 2");
    assert.equal(formatShortDate("2027-01-03"), "Jan 3");
    assert.equal(formatShortDate("2027-12-26"), "Dec 26");
  });

  test("doesn't drift a day backwards", () => {
    // Parsing "2026-08-02" with `new Date(iso)` would read it as UTC midnight
    // and render as August 1 for anyone west of Greenwich. Building from
    // parts avoids that.
    assert.equal(formatShortDate("2026-08-01"), "Aug 1");
    assert.equal(formatShortDate("2026-01-01"), "Jan 1");
  });
});

describe("date codes", () => {
  test("usccbCodeFor is MMDDYY", () => {
    assert.equal(usccbCodeFor("2026-08-02"), "080226");
    assert.equal(usccbCodeFor("2027-01-03"), "010327");
    assert.equal(usccbCodeFor("2027-12-26"), "122627");
  });

  test("campaignCodeFor is YYMMDD", () => {
    assert.equal(campaignCodeFor("2026-08-02"), "260802");
    assert.equal(campaignCodeFor("2027-01-03"), "270103");
    assert.equal(campaignCodeFor("2027-12-26"), "271226");
  });

  test("both are always six digits, including single-digit months and days", () => {
    for (const iso of ["2027-01-03", "2026-12-25", "2027-09-05"]) {
      assert.match(usccbCodeFor(iso), /^\d{6}$/, `usccb ${iso}`);
      assert.match(campaignCodeFor(iso), /^\d{6}$/, `campaign ${iso}`);
    }
  });

  test("the two codes are NOT interchangeable", () => {
    // Same six digits, different order. Substituting one for the other
    // silently points at the wrong USCCB page or mislabels a campaign.
    const iso = "2026-08-02";
    assert.notEqual(usccbCodeFor(iso), campaignCodeFor(iso));
    assert.equal(usccbCodeFor(iso), "080226");
    assert.equal(campaignCodeFor(iso), "260802");
  });

  test("campaign codes sort chronologically as plain strings", () => {
    // This is why the campaign code is YYMMDD rather than MMDDYY: GA sorts
    // campaign names as text.
    const dates = ["2026-12-27", "2027-01-03", "2026-08-02", "2027-11-28"];
    const sorted = dates.map(campaignCodeFor).sort();
    assert.deepEqual(sorted, ["260802", "261227", "270103", "271128"]);
  });
});

describe("date windows — measured from today, not from the data", () => {
  const dec2026 = new Date(2026, 11, 6);  // 6 December 2026
  const jan2027 = new Date(2027, 0, 15);  // 15 January 2027

  test("currentMonthKey", () => {
    assert.equal(currentMonthKey(dec2026), "2026-12");
    assert.equal(currentMonthKey(jan2027), "2027-01");
  });

  test("recentMonths ends with the current month, oldest first", () => {
    assert.deepEqual(recentMonths(3, dec2026), ["2026-10", "2026-11", "2026-12"]);
  });

  test("recentMonths crosses the year boundary correctly", () => {
    assert.deepEqual(recentMonths(3, jan2027), ["2026-11", "2026-12", "2027-01"]);
  });

  test("recentMonths(12) is a full year ending now", () => {
    const got = recentMonths(12, dec2026);
    assert.equal(got.length, 12);
    assert.equal(got[0], "2026-01");
    assert.equal(got[11], "2026-12");
  });

  test("recentMonths(1) is just this month", () => {
    assert.deepEqual(recentMonths(1, dec2026), ["2026-12"]);
  });

  test("withoutFutureMonths keeps the current month but drops later ones", () => {
    const all = ["2026-10", "2026-11", "2026-12", "2027-01", "2027-06"];
    assert.deepEqual(withoutFutureMonths(all, dec2026), ["2026-10", "2026-11", "2026-12"]);
  });

  test("REGRESSION: creating next year's months must not slide the window forward", () => {
    // The original bug. With 2027 created ahead of time, taking "the 12 most
    // recent months on record" returned mostly 2027 and dropped real 2026
    // months that had actually happened.
    const onRecord = [
      "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
      "2027-01", "2027-02", "2027-03", "2027-04", "2027-05", "2027-06",
      "2027-07", "2027-08",
    ];

    const buggy = [...onRecord].sort((a, b) => b.localeCompare(a)).slice(0, 12).sort();
    assert.ok(buggy.includes("2027-08"), "precondition: the old approach reached into the future");
    assert.ok(!buggy.includes("2026-07"), "precondition: the old approach dropped a real month");

    const fixed = recentMonths(12, dec2026).filter((m) => onRecord.includes(m));
    assert.deepEqual(fixed, ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]);
    assert.ok(fixed.every((m) => m <= "2026-12"), "no future months survived");
  });

  test("a gap in the records doesn't shift the window", () => {
    // Skipping a month should leave a hole, not pull an older month in.
    const onRecord = ["2026-08", "2026-10", "2026-11", "2026-12"];
    const got = recentMonths(6, dec2026).filter((m) => onRecord.includes(m));
    assert.deepEqual(got, ["2026-08", "2026-10", "2026-11", "2026-12"]);
  });
});
