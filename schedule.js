import { db } from "./firebase-config.js";
import { liturgicalColor, parseIsoDate } from "./liturgical.js";
import { buildDisplayNames, displayName } from "./names.js";
import { ROLE_LIST, rolesForWeek, hasCustomRoles } from "./roles.js";
import { monthLabel } from "./dates.js";
import {
  collection,
  getDocs,
  getDoc,
  doc,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-lite.js";

// ---------------------------------------------------------------------------
// Public schedule page. Read-only — no sign-in, no form.
//
// A week only shows up here once an admin has explicitly marked it
// "Published" in the Schedule section of the admin page (a `published` flag
// on that week's entry in months/{month}.weeks). Unpublished weeks, and
// months with no published weeks at all, are simply skipped.
// ---------------------------------------------------------------------------

const loadingCard = document.getElementById("loadingCard");
const emptyCard = document.getElementById("emptyCard");
const scheduleContent = document.getElementById("scheduleContent");

function hideLoading() {
  if (loadingCard) loadingCard.hidden = true;
}

function showEmpty() {
  hideLoading();
  if (emptyCard) emptyCard.hidden = false;
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ),
  ]);
}

// Privacy: the page shows first names ("Jane") rather than the full names
// stored in Firestore, adding a last initial only where a first name would
// be ambiguous. Shared with the email generator via names.js so the two
// address people identically.
//
// Ambiguity is judged across every name on the whole published schedule,
// not per-Sunday, so a person reads the same way all the way down the page.
// The roster would be the ideal pool, but it's admin-only in
// firestore.rules and this page is public — the schedule is the right pool
// here anyway, since it's exactly the set of people shown.
let displayNames = new Map();

function toDisplayName(fullName) {
  return displayName(displayNames, fullName);
}

// Builds the "who's serving" line for one role on one date. Only names that
// are actually filled in are shown — an unfilled slot is just left out
// rather than calling attention to the gap on the public page. Used for
// every role except Lector, where slot order matters (see lectorSlots).
function peopleForRole(scheduleForDate, role) {
  const slots = scheduleForDate?.[role];
  if (!Array.isArray(slots)) return [];
  return slots.filter(Boolean).map(toDisplayName);
}

// "1°", "2°" — marks the reading's position without reading as a numbered
// list, which is what the old "1." looked like.
function slotLabel(n) {
  return `${n}°`;
}

// Lector has a fixed first-reader/second-reader order (unlike Extraordinary
// Minister and Collector, which are interchangeable), so it's numbered
// rather than just listed — and unlike the other roles, an empty slot still
// needs to show as "1°" or "2°" so the numbering itself stays meaningful.
// Defaults to 2 slots if nothing's been assigned yet at all.
function lectorSlots(scheduleForDate) {
  const raw = scheduleForDate?.["Lector"];
  return Array.isArray(raw) && raw.length ? raw : [null, null];
}

// Builds one row: the date/title in the first (accented) cell, then one
// cell per role in ROLE_LIST — roles run as columns across the table
// rather than stacked underneath each date, so a whole month reads as one
// scannable grid.
function buildWeekRow(week, scheduleForDate) {
  const tr = document.createElement("tr");

  const dateTd = document.createElement("td");
  // Computed from the date itself, same as the title, rather than parsed
  // out of the title text — this way it's correct even for a custom day
  // (Christmas Eve, an Easter Vigil) whose title is free text with no fixed
  // wording to key off of. See liturgical.js for the season logic.
  const color = liturgicalColor(parseIsoDate(week.date));
  dateTd.className = `schedule-date-cell liturgical-${color}`;

  const dateSpan = document.createElement("span");
  dateSpan.className = "schedule-week-date";
  dateSpan.textContent = week.label || week.date;
  dateTd.appendChild(dateSpan);

  if (week.title) {
    const titleSpan = document.createElement("span");
    titleSpan.className = "schedule-week-title";
    titleSpan.textContent = week.title;
    dateTd.appendChild(titleSpan);
  }
  tr.appendChild(dateTd);

  for (const role of ROLE_LIST) {
    const td = document.createElement("td");

    if (role === "Lector") {
      // Numbered — first reader, second reader — since the order is fixed,
      // unlike Extraordinary Minister and Collector below.
      lectorSlots(scheduleForDate).forEach((slot, i) => {
        const nameSpan = document.createElement("span");
        nameSpan.className = "schedule-role-name";
        if (slot) {
          nameSpan.textContent = `${slotLabel(i + 1)} ${toDisplayName(slot)}`;
        } else {
          nameSpan.textContent = `${slotLabel(i + 1)} TBD`;
          nameSpan.classList.add("is-tbd");
        }
        td.appendChild(nameSpan);
      });
    } else {
      const people = peopleForRole(scheduleForDate, role);
      if (people.length) {
        // One name per line, rather than a comma-separated run — reads
        // more like a roster than a sentence, especially with 2 slots.
        // Unlike Lector, these roles are interchangeable, so no numbering.
        for (const name of people) {
          const nameSpan = document.createElement("span");
          nameSpan.className = "schedule-role-name";
          nameSpan.textContent = name;
          td.appendChild(nameSpan);
        }
      } else {
        td.textContent = "TBD";
        td.classList.add("is-tbd");
      }
    }

    tr.appendChild(td);
  }

  return tr;
}

// A Triduum liturgy doesn't fit the month's three-column grid — the Vigil has
// seven readers and candle bearers, Good Friday has no collection. Rather
// than widening every row with columns that are blank for ordinary Sundays,
// those dates render as their own block underneath the table.
function buildCustomDayBlock(week, scheduleForDate) {
  const wrap = document.createElement("div");
  const color = liturgicalColor(parseIsoDate(week.date));
  wrap.className = `custom-day-block liturgical-${color}`;

  const head = document.createElement("div");
  head.className = "custom-day-head";

  const dateSpan = document.createElement("span");
  dateSpan.className = "schedule-week-date";
  dateSpan.textContent = week.label || week.date;
  head.appendChild(dateSpan);

  if (week.title) {
    const titleSpan = document.createElement("span");
    titleSpan.className = "schedule-week-title";
    titleSpan.textContent = week.title;
    head.appendChild(titleSpan);
  }
  wrap.appendChild(head);

  const list = document.createElement("div");
  list.className = "custom-day-roles";

  for (const { name: role, slots: needed } of rolesForWeek(week)) {
    const row = document.createElement("div");
    row.className = "custom-day-role";

    const label = document.createElement("span");
    label.className = "custom-day-role-name";
    label.textContent = role;
    row.appendChild(label);

    const stored = Array.isArray(scheduleForDate?.[role]) ? scheduleForDate[role] : [];
    const names = stored.filter(Boolean).map(toDisplayName);

    const people = document.createElement("span");
    people.className = "custom-day-role-people";
    if (names.length) {
      people.textContent = names.join(", ");
      // Say how many are still needed rather than silently showing fewer.
      if (names.length < needed) {
        const short = document.createElement("span");
        short.className = "custom-day-short";
        short.textContent = ` +${needed - names.length} needed`;
        people.appendChild(short);
      }
    } else {
      people.textContent = "TBD";
      people.classList.add("is-tbd");
    }
    row.appendChild(people);
    list.appendChild(row);
  }

  wrap.appendChild(list);
  return wrap;
}

function buildMonthGroup(month, weeks, scheduleDoc) {
  const group = document.createElement("div");
  group.className = "month-group";
  group.id = `month-${month}`; // scroll target for the side nav

  const divider = document.createElement("h2");
  divider.className = "month-divider";
  divider.textContent = monthLabel(month);
  group.appendChild(divider);

  const scroll = document.createElement("div");
  scroll.className = "table-scroll";

  const table = document.createElement("table");
  table.className = "schedule-table";

  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  const dateTh = document.createElement("th");
  dateTh.textContent = "Date";
  headRow.appendChild(dateTh);
  for (const role of ROLE_LIST) {
    const th = document.createElement("th");
    th.className = "schedule-role-col";
    // Multi-word role names (e.g. "Extraordinary Minister") wrap onto their
    // own line per word rather than however the browser happens to break
    // them, so a narrow column still reads cleanly.
    for (const word of role.split(" ")) {
      const wordSpan = document.createElement("span");
      wordSpan.className = "schedule-role-col-word";
      wordSpan.textContent = word;
      th.appendChild(wordSpan);
    }
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const standard = weeks.filter((w) => !hasCustomRoles(w));
  const custom = weeks.filter((w) => hasCustomRoles(w));

  const tbody = document.createElement("tbody");
  for (const week of standard) {
    const scheduleForDate = scheduleDoc?.[week.date] || {};
    tbody.appendChild(buildWeekRow(week, scheduleForDate));
  }
  table.appendChild(tbody);

  // Only render the grid if there's anything in it — a Holy Week month could
  // be entirely custom days.
  if (standard.length) {
    scroll.appendChild(table);
    group.appendChild(scroll);
  }

  for (const week of custom) {
    group.appendChild(buildCustomDayBlock(week, scheduleDoc?.[week.date] || {}));
  }

  return group;
}

// How many months to show at once. Without a cap the page grew without
// bound — every month ever published, rendered and fetched on every visit,
// so a parish two years in would pay 25 Firestore reads to look at this
// month. Older months are a click away instead.
const MONTHS_PER_PAGE = 12;

let allPublished = []; // [{ month, weeks }] newest-first, every published month
let loaded = [];       // the subset actually fetched and rendered so far

async function fetchScheduleDoc(month) {
  try {
    const snap = await withTimeout(
      getDoc(doc(db, "schedules", month)),
      10000,
      `Schedule lookup for ${month}`
    );
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    console.warn(`[schedule] Couldn't load assignments for ${month}:`, err.message);
    return null;
  }
}

// Pulls in the next page of months. Only these get their assignments
// fetched — that's where the read saving actually comes from; capping the
// render alone would still have cost a read per month.
async function loadNextPage() {
  const next = allPublished.slice(loaded.length, loaded.length + MONTHS_PER_PAGE);
  if (!next.length) return;

  const docs = await Promise.all(next.map(({ month }) => fetchScheduleDoc(month)));
  next.forEach((entry, i) => loaded.push({ ...entry, scheduleDoc: docs[i] }));
  console.log(`[schedule] Loaded ${loaded.length} of ${allPublished.length} month(s)`);
}

// Redraws everything loaded so far, rather than appending the new page.
//
// That's deliberate: how a name is shortened depends on every other name on
// the page, so revealing older months can turn a lone "John" into "John S".
// Appending would leave the months already on screen showing the old form,
// with the same person written two ways on one page. A full redraw keeps
// them consistent.
function renderLoaded() {
  const everyName = [];
  for (const { scheduleDoc } of loaded) {
    for (const day of Object.values(scheduleDoc || {})) {
      for (const slots of Object.values(day || {})) {
        if (Array.isArray(slots)) everyName.push(...slots.filter(Boolean));
      }
    }
  }
  displayNames = buildDisplayNames(everyName);

  scheduleContent.innerHTML = "";
  for (const { month, weeks, scheduleDoc } of loaded) {
    scheduleContent.appendChild(buildMonthGroup(month, weeks, scheduleDoc));
  }

  renderShowOlder();
  buildMonthNav(loaded.map((m) => m.month));
}

// Sits after the last month. Only rendered when months are actually being
// withheld — if everything published already fits, there's nothing older to
// show and a dead button would just raise the question.
function renderShowOlder() {
  const remaining = allPublished.length - loaded.length;
  if (remaining <= 0) return;

  const wrap = document.createElement("div");
  wrap.className = "show-older-wrap";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "show-older-btn";
  const next = Math.min(remaining, MONTHS_PER_PAGE);
  btn.textContent = `Show ${next} older month${next === 1 ? "" : "s"}`;

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Loading…";
    // A full redraw can shift the page under the reader; pinning the scroll
    // position keeps the button roughly where their eye already was.
    const scrollY = window.scrollY;
    try {
      await loadNextPage();
      renderLoaded();
      window.scrollTo({ top: scrollY, behavior: "auto" });
    } catch (err) {
      console.error("[schedule] Couldn't load older months:", err.message);
      btn.disabled = false;
      btn.textContent = "Couldn't load — try again";
    }
  });

  wrap.appendChild(btn);
  scheduleContent.appendChild(wrap);
}

async function loadPublishedSchedule() {
  console.log("[schedule] Loading published weeks across all months");

  const monthsSnap = await withTimeout(
    getDocs(collection(db, "months")),
    10000,
    "Months lookup"
  );

  // Only months with at least one week marked `published`. Months run
  // newest-first (so the current month is at the top and scrolling down
  // goes further back), but the weeks *within* each month stay in normal
  // first-to-last order — doc ID is "YYYY-MM", so a plain string sort works
  // for both, just reversed at the month level.
  allPublished = [];
  monthsSnap.forEach((snap) => {
    const weeks = Array.isArray(snap.data().weeks) ? snap.data().weeks : [];
    const published = weeks
      .filter((w) => w.published)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (published.length) allPublished.push({ month: snap.id, weeks: published });
  });
  allPublished.sort((a, b) => b.month.localeCompare(a.month));

  console.log(
    `[schedule] Found ${allPublished.length} month(s) with published weeks`
  );

  if (!allPublished.length) {
    showEmpty();
    return;
  }

  await loadNextPage();
  renderLoaded();
  hideLoading();
}

// Month jump-nav pinned to the right edge. Hidden entirely on narrow
// screens (see the media query in style.css) — it's a hover affordance,
// which doesn't translate to touch, and there's no room for it there
// anyway. Only built when there's more than one month to jump between.
function buildMonthNav(months) {
  // Lives on <body>, not inside the content container, so a redraw has to
  // clear the previous one explicitly or they'd stack up.
  document.querySelector(".month-nav")?.remove();
  if (months.length < 2) return;

  const nav = document.createElement("nav");
  nav.className = "month-nav";
  nav.setAttribute("aria-label", "Jump to month");

  // Resting state: one faint tick mark per month, just enough to hint that
  // something lives over here. Purely decorative — the real links below
  // carry the labels and the accessible names — so it's hidden from
  // assistive tech and fades out as the labelled pills fade in.
  const hint = document.createElement("div");
  hint.className = "month-nav-hint";
  hint.setAttribute("aria-hidden", "true");
  for (let i = 0; i < months.length; i++) {
    const tick = document.createElement("span");
    tick.className = "month-nav-tick";
    hint.appendChild(tick);
  }
  nav.appendChild(hint);

  for (const month of months) {
    const link = document.createElement("a");
    link.className = "month-nav-item";
    link.href = `#month-${month}`;
    link.textContent = monthLabel(month);
    nav.appendChild(link);
  }

  document.body.appendChild(nav);
}

loadPublishedSchedule().catch((err) => {
  console.error("[schedule] Could not load the schedule:", err.message);
  hideLoading();
  if (emptyCard) {
    emptyCard.hidden = false;
    emptyCard.querySelector("p").textContent =
      "We couldn't load the schedule just now. Please refresh, or try again in a few minutes.";
  }
});
