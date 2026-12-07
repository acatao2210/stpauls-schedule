import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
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
