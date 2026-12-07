import { app, db } from "./firebase-config.js";
import { ROLE_LIST } from "./roles.js";
// The metric maths lives in its own module so it can be unit-tested
// without a browser or Firebase — see tests/stats-metrics.test.js.
import { computeStats } from "./stats-metrics.js";
import { isAllowedAdmin, adminErrorHint } from "./admins.js";
// Aliased: this page wants the short form ("Aug 2026") in its tables.
import {
  monthLabelShort as monthLabel,
  recentMonths,
  withoutFutureMonths,
} from "./dates.js";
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
// Admin allowlist lives in admins.js — see the import at the top.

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
const coverageLine = document.getElementById("coverageLine");
const exportBtn = document.getElementById("exportBtn");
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
    if (!isAllowedAdmin(user.email)) {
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
// Rendering
// ---------------------------------------------------------------------------
let current = null; // last computed result, for the detail panel

const COLUMNS = [
  { key: "name", label: "Person", type: "text" },
  ...ROLE_LIST.map((role) => ({ key: `role:${role}`, label: role, type: "num" })),
  { key: "assignments", label: "Total", type: "num" },
  { key: "expected", label: "Expected", type: "dec" },
  { key: "diff", label: "vs expected", type: "diff" },
  { key: "availabilityRate", label: "Offered", type: "pct" },
  { key: "selectionRate", label: "Picked when free", type: "pct" },
  { key: "submissionRate", label: "Forms in", type: "pct" },
];

let sortKey = "diff";
let sortDesc = false; // most under-used first — the question this page exists to answer

function valueFor(rec, key, monthsOpen) {
  if (key === "name") return rec.name;
  if (key.startsWith("role:")) {
    const role = key.slice(5);
    // Not qualified is a different thing from never picked, so it sorts and
    // reads as absent rather than as a zero.
    return rec.qualified.has(role) ? rec.byRole[role] || 0 : null;
  }
  if (key === "expected") return rec.expected || 0;
  if (key === "diff") return rec.assignments - rec.expected;
  if (key === "availabilityRate") {
    return rec.datesAsked ? rec.saidYes / rec.datesAsked : null;
  }
  if (key === "selectionRate") {
    return rec.schedulableYes ? rec.assignedWhenYes / rec.schedulableYes : null;
  }
  if (key === "submissionRate") {
    return monthsOpen ? rec.submissions / monthsOpen : null;
  }
  return rec[key] ?? 0;
}

function formatValue(v, type) {
  if (v === null) return "—";
  if (type === "pct") return `${Math.round(v * 100)}%`;
  if (type === "dec") return v.toFixed(1);
  if (type === "diff") {
    const r = Math.round(v * 10) / 10;
    if (Math.abs(r) < 0.05) return "0";
    return (r > 0 ? "+" : "") + r.toFixed(1);
  }
  return String(v);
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
    // Nulls mean "nothing to measure", not a bad score, so they sort last
    // whichever direction the column is pointing.
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return sortDesc ? bv - av : av - bv;
  });

  statsHead.innerHTML = "";
  for (const col of COLUMNS) {
    const th = document.createElement("th");
    th.textContent = col.label;
    th.scope = "col";
    th.className = "sortable" + (sortKey === col.key ? " is-sorted" : "");
    // Sorting was mouse-only: a plain <th> with a click handler is neither
    // focusable nor announced. tabindex + Enter/Space + aria-sort make the
    // column controls usable by keyboard and screen reader.
    th.tabIndex = 0;
    th.setAttribute(
      "aria-sort",
      sortKey === col.key ? (sortDesc ? "descending" : "ascending") : "none"
    );
    if (sortKey === col.key) {
      const caret = document.createElement("span");
      caret.className = "sort-caret";
      caret.textContent = sortDesc ? " ▾" : " ▴";
      caret.setAttribute("aria-hidden", "true");
      th.appendChild(caret);
    }
    const applySort = () => {
      if (sortKey === col.key) sortDesc = !sortDesc;
      else {
        sortKey = col.key;
        sortDesc = col.type !== "text";
      }
      renderTable();
      // Focus is lost when the header row is rebuilt; put it back on the
      // column just activated so keyboard users don't land at the top.
      const idx = COLUMNS.indexOf(col);
      statsHead.children[idx]?.focus();
    };
    th.addEventListener("click", applySort);
    th.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        applySort();
      }
    });
    statsHead.appendChild(th);
  }

  statsBody.innerHTML = "";
  for (const rec of rows) {
    const tr = document.createElement("tr");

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
      } else {
        td.textContent = formatValue(v, col.type);
        td.className = "num";
        if (v === null || v === 0) td.classList.add("is-muted");
        if (col.type === "diff" && v !== null) {
          // Only flag gaps worth acting on — a rota will never land exactly
          // on the expected value, and colouring every ±0.3 would be noise.
          if (v <= -1) td.classList.add("is-under");
          else if (v >= 1) td.classList.add("is-over");
        }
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

  const roles = document.createElement("p");
  roles.className = "hint";
  roles.textContent = `Serves as: ${[...rec.qualified].join(", ")}`;
  detailBody.appendChild(roles);

  const summary = document.createElement("p");
  summary.className = "hint";
  const rate = rec.schedulableYes
    ? Math.round((rec.assignedWhenYes / rec.schedulableYes) * 100)
    : null;
  const diff = rec.assignments - rec.expected;
  const diffText =
    Math.abs(diff) < 0.5
      ? "about what an even split would give them"
      : diff > 0
        ? `${diff.toFixed(1)} more than an even split would give them`
        : `${Math.abs(diff).toFixed(1)} fewer than an even split would give them`;

  summary.textContent =
    `Scheduled ${rec.assignments} time${rec.assignments === 1 ? "" : "s"} — ${diffText}. ` +
    `Offered ${rec.saidYes} of ${rec.datesAsked} date${rec.datesAsked === 1 ? "" : "s"} put to them. ` +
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
    th.scope = "col";
    hr.appendChild(th);
  }
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  // Every month in range, not just ones they appear in — a month they
  // skipped entirely is the most informative row on this table.
  for (const month of current.monthsInRange) {
    const e = rec.perMonth.get(month);
    const tr = document.createElement("tr");

    const cells = [
      monthLabel(month),
      e?.submitted ? "✓" : "—",
      e ? `${e.yes}/${e.asked}` : "—",
      e?.no ?? 0,
      ...ROLE_LIST.map((r) => (rec.qualified.has(r) ? e?.assignments[r] ?? 0 : "—")),
    ];
    cells.forEach((val, i) => {
      const td = document.createElement("td");
      td.textContent = val;
      if (i > 0) {
        td.className = "num";
        if (val === 0 || val === "—" || val === "0/0") td.classList.add("is-muted");
      }
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  detailBody.appendChild(table);

  detailCard.hidden = false;
  detailCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// Everything on screen, as a file you can take to a meeting.
function exportCsv() {
  const { stats, monthsOpen, monthsInRange } = current;
  const header = COLUMNS.map((c) => c.label);
  const lines = [header];

  for (const rec of [...stats.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    lines.push(
      COLUMNS.map((col) => {
        const v = valueFor(rec, col.key, monthsOpen);
        if (col.key === "name") return rec.name;
        if (v === null) return "";
        if (col.type === "pct") return Math.round(v * 100) / 100;
        if (col.type === "dec" || col.type === "diff") return Math.round(v * 10) / 10;
        return v;
      })
    );
  }

  // Quote everything and double any embedded quotes — names with commas
  // would otherwise split into extra columns.
  const csv = lines
    .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
    .join("\n");

  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ministry-stats-${monthsInRange[0]}-to-${monthsInRange[monthsInRange.length - 1]}.csv`;
  a.click();
  URL.revokeObjectURL(url);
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

    // The window is measured from today's date, not from whichever months
    // happen to exist. Taking "the 12 most recent months on record" slid the
    // window into the future as soon as next year's dates were created,
    // quietly dropping real recent months off the back of it.
    //
    // Future months are excluded from every range, "all time" included: a
    // month nobody could have served in or submitted for yet would otherwise
    // count toward monthsOpen and depress everyone's response rate.
    const existing = withoutFutureMonths([...weeksByMonth.keys()]);
    const monthsInRange = (
      isAllTime ? existing : recentMonths(Number(rangeValue)).filter((m) => weeksByMonth.has(m))
    )
      .slice()
      .sort((a, b) => a.localeCompare(b));

    if (!monthsInRange.length) {
      summaryLine.textContent = isAllTime
        ? "No months are set up yet."
        : `Nothing to show — no months are set up in the last ${rangeValue} months. Try a wider range.`;
      tableCard.hidden = true;
      detailCard.hidden = true;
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
    const cov = result.coverage;
    const covPct = cov.intended ? Math.round((cov.filled / cov.intended) * 100) : null;

    summaryLine.textContent =
      `${monthsInRange.length} month${monthsInRange.length === 1 ? "" : "s"} ` +
      `(${monthLabel(monthsInRange[0])} – ${monthLabel(monthsInRange[monthsInRange.length - 1])}), ` +
      `${scheduled} with a schedule · ${roster.length} on the roster · ` +
      `${responses.filter((r) => monthsInRange.includes(r.month)).length} submissions`;

    // Coverage is the operational counterpart to per-person fairness: "we
    // were short a lector nine times" is the line that changes behaviour.
    if (cov.intended) {
      const shortfalls = ROLE_LIST.filter((r) => cov.byRole[r].intended > cov.byRole[r].filled)
        .map((r) => `${cov.byRole[r].intended - cov.byRole[r].filled} ${r}`)
        .join(", ");
      coverageLine.hidden = false;
      coverageLine.textContent =
        `Coverage: ${cov.filled} of ${cov.intended} slots filled across ${cov.datesScheduled} ` +
        `scheduled date${cov.datesScheduled === 1 ? "" : "s"} (${covPct}%).` +
        (cov.unfilled ? ` Short: ${shortfalls}.` : " Nothing left unfilled.");
      coverageLine.classList.toggle("is-short", cov.unfilled > 0);
    } else {
      coverageLine.hidden = true;
    }

    tableHint.textContent =
      "Click any column to sort, or a name for their month-by-month history. " +
      "“Expected” is what an even split among available, qualified people would have given them, " +
      "so “vs expected” reads directly as over- or under-use. " +
      "“Offered” is the share of dates put to them that they said yes to; " +
      "“Picked when free” the share of those offers that turned into an assignment, " +
      "counting only months that have a schedule. A dash means there's nothing to measure — " +
      "usually a role they don't serve.";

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
    statsError.textContent =
      "Couldn't load stats: " + err.message + adminErrorHint(err, auth.currentUser?.email);
    statsError.hidden = false;
  } finally {
    refreshBtn.disabled = false;
  }
}

exportBtn.addEventListener("click", () => { if (current) exportCsv(); });

rangeSelect.addEventListener("change", run);
refreshBtn.addEventListener("click", run);
