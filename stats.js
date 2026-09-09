import { app, db } from "./firebase-config.js";
import { ROLE_LIST } from "./roles.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection,
  query,
  where,
  getDocs,
  getDoc,
  doc,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-lite.js";

// ---------------------------------------------------------------------------
// Ministry stats — admin only.
//
// Answers, per person, over a chosen window:
//   * how often they were scheduled, split by role
//   * how often they said they were available
//   * what share of their available Sundays they were actually picked for
//   * how reliably they fill in the availability form at all
//
// Admin-gated because it needs `roster` and `responses`, both admin-only in
// firestore.rules — and `responses` carries the free-text name and notes
// people typed, which is exactly the sort of thing that shouldn't be public.
//
// A caveat that shapes several numbers below: availability can only be
// attributed to someone whose submission was *linked* to a roster name on
// the admin page. Unlinked submissions are counted and surfaced as a
// warning rather than silently dragging every rate down.
// ---------------------------------------------------------------------------
const auth = getAuth(app);
const ALLOWED_ADMIN_EMAILS = ["acatao2210@gmail.com"];

const loginCard = document.getElementById("loginCard");
const loginForm = document.getElementById("loginForm");
const loginEmail = document.getElementById("loginEmail");
const loginPassword = document.getElementById("loginPassword");
const loginBtn = document.getElementById("loginBtn");
const loginError = document.getElementById("loginError");
const googleSignInBtn = document.getElementById("googleSignInBtn");
const statsView = document.getElementById("statsView");

const rangeSelect = document.getElementById("rangeSelect");
const refreshBtn = document.getElementById("refreshBtn");
const summaryLine = document.getElementById("summaryLine");
const warningLine = document.getElementById("warningLine");
const statsError = document.getElementById("statsError");
const tableCard = document.getElementById("tableCard");
const tableHint = document.getElementById("tableHint");
const statsHead = document.getElementById("statsHead");
const statsBody = document.getElementById("statsBody");
const detailCard = document.getElementById("detailCard");
const detailName = document.getElementById("detailName");
const detailBody = document.getElementById("detailBody");
const detailCloseBtn = document.getElementById("detailCloseBtn");

// ---------------------------------------------------------------------------
// Auth (mirrors admin.js)
// ---------------------------------------------------------------------------
loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  loginBtn.disabled = true;
  loginBtn.textContent = "Signing in…";
  try {
    await signInWithEmailAndPassword(auth, loginEmail.value.trim(), loginPassword.value);
  } catch (err) {
    console.warn("[auth] Sign-in failed:", err.code || err.message);
    loginError.textContent = "Sign-in failed: " + (err.message || "check your email/password.");
    loginError.hidden = false;
  } finally {
    loginBtn.disabled = false;
    loginBtn.textContent = "Sign in";
  }
});

googleSignInBtn.addEventListener("click", async () => {
  loginError.hidden = true;
  googleSignInBtn.disabled = true;
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
  } catch (err) {
    if (err.code !== "auth/popup-closed-by-user") {
      loginError.textContent = "Google sign-in failed: " + (err.message || "please try again.");
      loginError.hidden = false;
    }
  } finally {
    googleSignInBtn.disabled = false;
  }
});

let booted = false;

onAuthStateChanged(auth, (user) => {
  if (user) {
    if (!ALLOWED_ADMIN_EMAILS.includes(user.email)) {
      console.warn("[auth] Not on the admin allowlist; signing out");
      loginError.textContent = "This Google account isn't authorized for admin access.";
      loginError.hidden = false;
      signOut(auth);
      return;
    }
    loginCard.hidden = true;
    statsView.hidden = false;
    if (!booted) {
      booted = true;
      run();
    }
  } else {
    loginCard.hidden = false;
    statsView.hidden = true;
  }
});

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------
function monthLabel(yearMonth) {
  const [y, m] = yearMonth.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "short", year: "numeric" });
}

// Firestore's `in` operator caps at 30 values, so a wide range has to be
// split across several queries.
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function loadResponses(months, isAllTime) {
  // All-time reads the collection once; a bounded range filters server-side
  // so we're not pulling years of submissions to look at six months.
  if (isAllTime) {
    const snap = await getDocs(collection(db, "responses"));
    return snap.docs.map((d) => d.data());
  }
  const groups = await Promise.all(
    chunk(months, 30).map((batch) =>
      getDocs(query(collection(db, "responses"), where("month", "in", batch)))
    )
  );
  return groups.flatMap((snap) => snap.docs.map((d) => d.data()));
}

// ---------------------------------------------------------------------------
// Metrics
//
// The subtle one is the selection rate. Its denominator is not simply "dates
// you said yes to" — it's "dates you said yes to that were actually
// scheduled". A month nobody got round to assigning would otherwise punish
// everyone who offered to serve in it, which would read as unfairness that
// never happened.
// ---------------------------------------------------------------------------
function computeStats({ roster, monthsInRange, weeksByMonth, schedules, responses }) {
  const stats = new Map(); // name -> record

  const blank = (name, onRoster) => ({
    name,
    onRoster,
    byRole: Object.fromEntries(ROLE_LIST.map((r) => [r, 0])),
    assignments: 0,
    saidYes: 0,
    saidNo: 0,
    schedulableYes: 0,   // yes-dates in months that actually have a schedule
    assignedWhenYes: 0,
    assignedWithoutYes: 0,
    submissions: 0,
    perMonth: new Map(), // month -> { submitted, yes, no, assignments{} }
  });

  const ensure = (name, onRoster = false) => {
    if (!stats.has(name)) stats.set(name, blank(name, onRoster));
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
        assignments: Object.fromEntries(ROLE_LIST.map((r) => [r, 0])),
      });
    }
    return rec.perMonth.get(month);
  };

  // --- assignments ---------------------------------------------------------
  // Tracked as name -> Set(dates) too, so the yes/assigned cross-check below
  // can ask "was this person on that specific Sunday" cheaply.
  const assignedDates = new Map();
  for (const month of monthsInRange) {
    const sched = schedules.get(month);
    if (!sched) continue;
    for (const [date, day] of Object.entries(sched)) {
      for (const role of ROLE_LIST) {
        const slots = Array.isArray(day?.[role]) ? day[role] : [];
        for (const name of slots.filter(Boolean)) {
          const rec = ensure(name);
          rec.byRole[role] += 1;
          rec.assignments += 1;
          perMonthEntry(rec, month).assignments[role] += 1;
          if (!assignedDates.has(name)) assignedDates.set(name, new Set());
          assignedDates.get(name).add(date);
        }
      }
    }
  }

  // --- availability --------------------------------------------------------
  let unlinked = 0;
  for (const resp of responses) {
    if (!monthSet.has(resp.month)) continue;
    if (!resp.linkedRosterName) {
      unlinked += 1;
      continue;
    }
    const rec = ensure(resp.linkedRosterName);
    const entry = perMonthEntry(rec, resp.month);
    // A month counts as "submitted" once, even if someone sent two forms.
    if (!entry.submitted) {
      entry.submitted = true;
      rec.submissions += 1;
    }

    for (const item of resp.responses || []) {
      if (item.status === "yes") {
        rec.saidYes += 1;
        entry.yes += 1;
        if (monthHasSchedule.get(resp.month)) {
          rec.schedulableYes += 1;
          if (assignedDates.get(resp.linkedRosterName)?.has(item.date)) {
            rec.assignedWhenYes += 1;
          }
        }
      } else if (item.status === "no") {
        rec.saidNo += 1;
        entry.no += 1;
      }
    }
  }

  // --- assigned without having said yes ------------------------------------
  // Either they were slotted in manually, or they never submitted that month.
  // Worth surfacing: a high number means the schedule isn't really being
  // driven by what people offered.
  const yesDatesByName = new Map();
  for (const resp of responses) {
    if (!monthSet.has(resp.month) || !resp.linkedRosterName) continue;
    if (!yesDatesByName.has(resp.linkedRosterName)) {
      yesDatesByName.set(resp.linkedRosterName, new Set());
    }
    for (const item of resp.responses || []) {
      if (item.status === "yes") yesDatesByName.get(resp.linkedRosterName).add(item.date);
    }
  }
  for (const [name, dates] of assignedDates) {
    const yes = yesDatesByName.get(name) || new Set();
    const rec = stats.get(name);
    for (const d of dates) if (!yes.has(d)) rec.assignedWithoutYes += 1;
  }

  return { stats, unlinked, monthsOpen: monthsInRange.length };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
let current = null; // last computed result, for the detail panel

const COLUMNS = [
  { key: "name", label: "Person", type: "text" },
  ...ROLE_LIST.map((role) => ({ key: `role:${role}`, label: role, type: "num" })),
  { key: "assignments", label: "Total", type: "num" },
  { key: "saidYes", label: "Said yes", type: "num" },
  { key: "selectionRate", label: "Picked when free", type: "pct" },
  { key: "submissionRate", label: "Forms in", type: "pct" },
];

let sortKey = "assignments";
let sortDesc = true;

function valueFor(rec, key, monthsOpen) {
  if (key === "name") return rec.name;
  if (key.startsWith("role:")) return rec.byRole[key.slice(5)] || 0;
  if (key === "selectionRate") {
    return rec.schedulableYes ? rec.assignedWhenYes / rec.schedulableYes : null;
  }
  if (key === "submissionRate") {
    return monthsOpen ? rec.submissions / monthsOpen : null;
  }
  return rec[key] ?? 0;
}

function formatPct(v) {
  return v === null ? "—" : `${Math.round(v * 100)}%`;
}

function renderTable() {
  const { stats, monthsOpen } = current;
  const rows = [...stats.values()];

  rows.sort((a, b) => {
    const av = valueFor(a, sortKey, monthsOpen);
    const bv = valueFor(b, sortKey, monthsOpen);
    if (typeof av === "string") {
      return sortDesc ? bv.localeCompare(av) : av.localeCompare(bv);
    }
    // Nulls (no data to compute a rate from) always sort last rather than
    // being treated as zero, which would look like a real bad score.
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return sortDesc ? bv - av : av - bv;
  });

  statsHead.innerHTML = "";
  for (const col of COLUMNS) {
    const th = document.createElement("th");
    th.textContent = col.label;
    th.className = "sortable" + (sortKey === col.key ? " is-sorted" : "");
    if (sortKey === col.key) {
      const caret = document.createElement("span");
      caret.className = "sort-caret";
      caret.textContent = sortDesc ? " ▾" : " ▴";
      th.appendChild(caret);
    }
    th.addEventListener("click", () => {
      if (sortKey === col.key) sortDesc = !sortDesc;
      else {
        sortKey = col.key;
        sortDesc = col.type !== "text";
      }
      renderTable();
    });
    statsHead.appendChild(th);
  }

  statsBody.innerHTML = "";
  for (const rec of rows) {
    const tr = document.createElement("tr");
    tr.className = "stats-row";

    for (const col of COLUMNS) {
      const td = document.createElement("td");
      const v = valueFor(rec, col.key, monthsOpen);

      if (col.key === "name") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "name-btn";
        btn.textContent = rec.name;
        btn.addEventListener("click", () => showDetail(rec.name));
        td.appendChild(btn);
        if (!rec.onRoster) {
          const tag = document.createElement("span");
          tag.className = "off-roster-tag";
          tag.textContent = "not on roster";
          td.appendChild(tag);
        }
      } else if (col.type === "pct") {
        td.textContent = formatPct(v);
        td.className = "num" + (v === null ? " is-muted" : "");
      } else {
        td.textContent = v;
        td.className = "num" + (v === 0 ? " is-muted" : "");
      }
      tr.appendChild(td);
    }
    statsBody.appendChild(tr);
  }

  tableCard.hidden = false;
}

function showDetail(name) {
  const rec = current.stats.get(name);
  if (!rec) return;

  detailName.textContent = name;
  detailBody.innerHTML = "";

  const summary = document.createElement("p");
  summary.className = "hint";
  const rate = rec.schedulableYes ? Math.round((rec.assignedWhenYes / rec.schedulableYes) * 100) : null;
  summary.textContent =
    `Scheduled ${rec.assignments} time${rec.assignments === 1 ? "" : "s"}. ` +
    `Offered ${rec.saidYes} date${rec.saidYes === 1 ? "" : "s"}, said no to ${rec.saidNo}. ` +
    (rate === null
      ? "Not enough data to work out how often they're picked."
      : `Picked for ${rate}% of the dates they offered.`) +
    (rec.assignedWithoutYes
      ? ` Scheduled ${rec.assignedWithoutYes} time${rec.assignedWithoutYes === 1 ? "" : "s"} on a date they hadn't offered.`
      : "");
  detailBody.appendChild(summary);

  const table = document.createElement("table");
  table.className = "detail-table";
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  for (const label of ["Month", "Form", "Offered", "Declined", ...ROLE_LIST]) {
    const th = document.createElement("th");
    th.textContent = label;
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  // Every month in range, not just ones they appear in — a month they
  // skipped entirely is the most interesting row on this table.
  for (const month of current.monthsInRange) {
    const e = rec.perMonth.get(month);
    const tr = document.createElement("tr");

    const cells = [
      monthLabel(month),
      e?.submitted ? "✓" : "—",
      e?.yes ?? 0,
      e?.no ?? 0,
      ...ROLE_LIST.map((r) => e?.assignments[r] ?? 0),
    ];
    cells.forEach((val, i) => {
      const td = document.createElement("td");
      td.textContent = val;
      if (i > 0) td.className = "num" + (val === 0 || val === "—" ? " is-muted" : "");
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  detailBody.appendChild(table);

  detailCard.hidden = false;
  detailCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

detailCloseBtn.addEventListener("click", () => { detailCard.hidden = true; });

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------
async function run() {
  statsError.hidden = true;
  warningLine.hidden = true;
  detailCard.hidden = true;
  summaryLine.textContent = "Loading…";
  refreshBtn.disabled = true;

  try {
    const rangeValue = rangeSelect.value;
    const isAllTime = rangeValue === "all";

    const [rosterSnap, monthsSnap] = await Promise.all([
      getDocs(collection(db, "roster")),
      getDocs(collection(db, "months")),
    ]);

    const roster = rosterSnap.docs.map((d) => ({ name: d.id, ...d.data() }));

    const weeksByMonth = new Map();
    monthsSnap.forEach((snap) => {
      const weeks = Array.isArray(snap.data().weeks) ? snap.data().weeks : [];
      if (weeks.length) weeksByMonth.set(snap.id, weeks);
    });

    // Newest first, then take the window; sorted back to ascending so the
    // detail table reads forwards in time.
    const allMonths = [...weeksByMonth.keys()].sort((a, b) => b.localeCompare(a));
    const monthsInRange = (isAllTime ? allMonths : allMonths.slice(0, Number(rangeValue)))
      .slice()
      .sort((a, b) => a.localeCompare(b));

    if (!monthsInRange.length) {
      summaryLine.textContent = "No months are set up yet.";
      tableCard.hidden = true;
      return;
    }

    const [scheduleDocs, responses] = await Promise.all([
      Promise.all(
        monthsInRange.map(async (month) => {
          try {
            const snap = await getDoc(doc(db, "schedules", month));
            return [month, snap.exists() ? snap.data() : null];
          } catch (err) {
            console.warn(`[stats] Couldn't load schedule for ${month}:`, err.message);
            return [month, null];
          }
        })
      ),
      loadResponses(monthsInRange, isAllTime),
    ]);

    const schedules = new Map(scheduleDocs);
    const result = computeStats({ roster, monthsInRange, weeksByMonth, schedules, responses });
    current = { ...result, monthsInRange };

    const scheduled = monthsInRange.filter((m) => schedules.get(m)).length;
    summaryLine.textContent =
      `${monthsInRange.length} month${monthsInRange.length === 1 ? "" : "s"} ` +
      `(${monthLabel(monthsInRange[0])} – ${monthLabel(monthsInRange[monthsInRange.length - 1])}), ` +
      `${scheduled} with a schedule · ${roster.length} on the roster · ` +
      `${responses.filter((r) => monthsInRange.includes(r.month)).length} submissions`;

    tableHint.textContent =
      "Click any column to sort, or a name for their month-by-month history. " +
      "“Picked when free” is the share of offered dates they were actually scheduled for, " +
      "counting only months that have a schedule. “Forms in” is how many of these months they submitted for.";

    if (result.unlinked) {
      warningLine.hidden = false;
      warningLine.textContent =
        `${result.unlinked} submission${result.unlinked === 1 ? "" : "s"} in this range ` +
        `${result.unlinked === 1 ? "isn't" : "aren't"} linked to a roster name, so ` +
        `${result.unlinked === 1 ? "it isn't" : "they aren't"} counted here. ` +
        `Link ${result.unlinked === 1 ? "it" : "them"} on the admin page to include ${result.unlinked === 1 ? "it" : "them"}.`;
    }

    renderTable();
  } catch (err) {
    console.error("[stats] Failed:", err.message);
    statsError.textContent = "Couldn't load stats: " + err.message;
    statsError.hidden = false;
  } finally {
    refreshBtn.disabled = false;
  }
}

rangeSelect.addEventListener("change", run);
refreshBtn.addEventListener("click", run);
