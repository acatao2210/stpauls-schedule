// `db` is the Lite Firestore instance from firebase-config.js (see that
// file for why) — the collection/query/etc. functions below have to come
// from the matching "-lite.js" bundle rather than the regular one, since
// they're built against a Lite Firestore instance internally and throw if
// mixed with the full SDK's. Auth isn't exported from firebase-config.js at
// all (only admin.js needs it), so it's built here from the shared `app`.
import { app, db } from "./firebase-config.js";
import { buildWeeksForMonth, usccbUrl } from "./liturgical.js";
import {
  ROLE_LIST,
  ROLE_SLOTS,
  ROTATION_EXEMPT_ROLES,
  rolesForWeek,
  roleNamesForWeek,
  slotsForRole,
  hasCustomRoles,
  unionOfRoles,
  defaultRoles,
} from "./roles.js";
import { isAllowedAdmin, adminErrorHint } from "./admins.js";
import { monthLabel as monthLabelLong, formatShortDate } from "./dates.js";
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
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
  increment,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-lite.js";

const auth = getAuth(app);

// ---------------------------------------------------------------------------
// Fuzzy name matching (free-text -> roster name). Lives only here, in the
// authenticated admin page — never shipped to the public site.
// ---------------------------------------------------------------------------
function normalizeName(str) {
  return (str || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array(n + 1);
  const curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

function tokenSimilarity(t1, t2) {
  if (t1 === t2) return 1;
  const minLen = Math.min(t1.length, t2.length);
  const maxLen = Math.max(t1.length, t2.length);
  // Prefix bonus only kicks in above a bare initial (2+ letters) — "B"
  // matching "Bart" shouldn't score nearly as confidently as "Ba" or
  // "Bart" would, since a single letter is too weak a signal on its own.
  if (minLen >= 2 && (t1.startsWith(t2) || t2.startsWith(t1))) {
    // Scaled by how much of the longer token the shorter one covers, so a
    // two-letter prefix doesn't score as high as a near-complete one.
    return 0.6 + 0.4 * (minLen / maxLen);
  }
  const dist = levenshtein(t1, t2);
  return 1 - dist / (maxLen || 1);
}

// How well every word the admin/visitor typed matches *some* word in the
// candidate name — e.g. typing just "Bart" against roster entry
// "Bart Luczynski" scores highly here even though the two full strings
// look very different overall (missing a whole last name). Deliberately
// scored against inputTokens.length rather than the candidate's token
// count, so a shorter typed name isn't penalized for the roster name
// having more parts than what was typed.
function tokenCoverageSimilarity(inputTokens, candidateTokens) {
  if (inputTokens.length === 0 || candidateTokens.length === 0) return 0;
  let total = 0;
  for (const t of inputTokens) {
    let best = 0;
    for (const ct of candidateTokens) {
      best = Math.max(best, tokenSimilarity(t, ct));
    }
    total += best;
  }
  return total / inputTokens.length;
}

function nameSimilarity(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return 0;

  const dist = levenshtein(na, nb);
  const longest = Math.max(na.length, nb.length) || 1;
  const direct = 1 - dist / longest;
  const reversed = 1 - levenshtein(na, nb.split(" ").reverse().join(" ")) / longest;

  const inputTokens = na.split(" ").filter(Boolean);
  const candidateTokens = nb.split(" ").filter(Boolean);
  const tokenCoverage = tokenCoverageSimilarity(inputTokens, candidateTokens);

  return Math.max(direct, reversed, tokenCoverage);
}

// Auto-link only fires above this similarity, given a device-key match
// already provides strong independent evidence it's the same person.
const AUTO_LINK_THRESHOLD = 0.55;

// Manual linking (picking from the dropdown) warns — but doesn't block —
// below this similarity, since a human is making the call and might
// legitimately know "Bob" is really "Robert Dunn." Lower bar than
// auto-link's threshold since there's no independent device signal here.
const MANUAL_LINK_WARN_THRESHOLD = 0.4;

// If some OTHER roster name matches the typed name meaningfully better
// than the one being considered, that's a red flag on its own — even if
// the candidate in question clears the thresholds above. E.g. typing
// "Mary Rallo" scoring 70% against "Mike Rallo" would normally pass, but
// if "Mary Rallo" is sitting right there in the roster at 100%, comparing
// against "Mike Rallo" was almost certainly the wrong candidate.
const RELATIVE_PENALTY_MARGIN = 0.12;

// Finds whichever roster entry best matches rawName, optionally ignoring
// one specific name (the candidate already being considered) so the
// comparison is "is there someone ELSE who fits better."
function findBestRosterMatch(rawName, excludeName) {
  let best = null;
  for (const person of rosterList) {
    if (person.name === excludeName) continue;
    const sim = nameSimilarity(rawName, person.name);
    if (!best || sim > best.sim) best = { name: person.name, sim };
  }
  return best;
}

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------
const loginCard = document.getElementById("loginCard");
const loginForm = document.getElementById("loginForm");
const loginEmail = document.getElementById("loginEmail");
const loginPassword = document.getElementById("loginPassword");
const loginBtn = document.getElementById("loginBtn");
const loginError = document.getElementById("loginError");
const googleSignInBtn = document.getElementById("googleSignInBtn");

const dashboard = document.getElementById("dashboard");
const signOutBtn = document.getElementById("signOutBtn");
const monthInput = document.getElementById("monthInput");
const refreshBtn = document.getElementById("refreshBtn");
const autoLinkBtn = document.getElementById("autoLinkBtn");
const summaryLine = document.getElementById("summaryLine");
const dashboardError = document.getElementById("dashboardError");
const responsesBody = document.getElementById("responsesBody");
const emptyState = document.getElementById("emptyState");

const rosterFileInput = document.getElementById("rosterFileInput");
const importRosterBtn = document.getElementById("importRosterBtn");
const rosterCount = document.getElementById("rosterCount");
const rosterImportStatus = document.getElementById("rosterImportStatus");

const addPersonForm = document.getElementById("addPersonForm");
const addPersonName = document.getElementById("addPersonName");
const addPersonEmail = document.getElementById("addPersonEmail");
const addPersonPhone = document.getElementById("addPersonPhone");
const addPersonBtn = document.getElementById("addPersonBtn");
const addPersonStatus = document.getElementById("addPersonStatus");

const editPersonSelect = document.getElementById("editPersonSelect");
const editPersonForm = document.getElementById("editPersonForm");
const editPersonName = document.getElementById("editPersonName");
const editPersonEmail = document.getElementById("editPersonEmail");
const editPersonPhone = document.getElementById("editPersonPhone");
const editPersonSaveBtn = document.getElementById("editPersonSaveBtn");
const editPersonDeleteBtn = document.getElementById("editPersonDeleteBtn");
const editPersonStatus = document.getElementById("editPersonStatus");

const weeklySummaryHead = document.getElementById("weeklySummaryHead");
const weeklySummaryBody = document.getElementById("weeklySummaryBody");
const toggleSummaryDetailBtn = document.getElementById("toggleSummaryDetailBtn");

const scheduleHead = document.getElementById("scheduleHead");
const scheduleBody = document.getElementById("scheduleBody");
const autoAssignBtn = document.getElementById("autoAssignBtn");
const clearScheduleBtn = document.getElementById("clearScheduleBtn");
const scheduleStatus = document.getElementById("scheduleStatus");

const createWeeksBtn = document.getElementById("createWeeksBtn");
const setActiveBtn = document.getElementById("setActiveBtn");
const activeMonthLine = document.getElementById("activeMonthLine");
const monthStatus = document.getElementById("monthStatus");
const monthWeeksBody = document.getElementById("monthWeeksBody");
const monthWeeksEmpty = document.getElementById("monthWeeksEmpty");
const monthsSummaryMeta = document.getElementById("monthsSummaryMeta");
const addDayDate = document.getElementById("addDayDate");
const addDayTitle = document.getElementById("addDayTitle");
const addDayBtn = document.getElementById("addDayBtn");
const importTemplatesBtn = document.getElementById("importTemplatesBtn");
const roleTemplatesMeta = document.getElementById("roleTemplatesMeta");
const templateSelect = document.getElementById("templateSelect");
const templateEditor = document.getElementById("templateEditor");
const templateName = document.getElementById("templateName");
const templateRoles = document.getElementById("templateRoles");
const addTemplateRoleBtn = document.getElementById("addTemplateRoleBtn");
const saveTemplateBtn = document.getElementById("saveTemplateBtn");
const deleteTemplateBtn = document.getElementById("deleteTemplateBtn");
const templateStatus = document.getElementById("templateStatus");
const addDayStatus = document.getElementById("addDayStatus");

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  console.log("[auth] Sign-in submitted");
  loginError.hidden = true;
  loginBtn.disabled = true;
  loginBtn.textContent = "Signing in…";
  try {
    await signInWithEmailAndPassword(auth, loginEmail.value.trim(), loginPassword.value);
    console.log("[auth] Sign-in succeeded");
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
  console.log("[auth] Google sign-in requested");
  loginError.hidden = true;
  googleSignInBtn.disabled = true;
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
    console.log("[auth] Google sign-in succeeded");
  } catch (err) {
    console.warn("[auth] Google sign-in failed:", err.code || err.message);
    if (err.code !== "auth/popup-closed-by-user") {
      loginError.textContent = "Google sign-in failed: " + (err.message || "please try again.");
      loginError.hidden = false;
    }
  } finally {
    googleSignInBtn.disabled = false;
  }
});

signOutBtn.addEventListener("click", () => {
  console.log("[auth] Sign-out requested");
  signOut(auth);
});

// Admin allowlist lives in admins.js — see the import at the top.

onAuthStateChanged(auth, async (user) => {
  if (user) {
    if (!isAllowedAdmin(user.email)) {
      console.warn("[auth] Signed-in account is not on the admin allowlist; signing out");
      loginError.textContent = "This Google account isn't authorized for admin access.";
      loginError.hidden = false;
      signOut(auth);
      return;
    }
    console.log("[auth] Auth state: signed in, loading dashboard");
    loginCard.hidden = true;
    dashboard.hidden = false;
    if (!monthInput.value) {
      // Defaults to whatever month the public form is currently asking about
      // (config/site.activeMonth in Firestore), so the dashboard opens on the
      // relevant month without you having to pick it. Falls back to the
      // current calendar month if nothing is live yet.
      try {
        await loadActiveMonth();
      } catch (err) {
        console.warn("[dashboard] Couldn't read the active month:", err.message);
      }
      const now = new Date();
      const thisMonth = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}`;
      monthInput.value = activeMonth || thisMonth;
      console.log(`[dashboard] Defaulted month picker to ${monthInput.value}`);
    }
    refreshDashboard();
  } else {
    console.log("[auth] Auth state: signed out, showing login");
    loginCard.hidden = false;
    dashboard.hidden = true;
  }
});

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
let rosterList = [];       // [{ name, email, phone, roles }]
// { [deviceKey]: { names: { [rosterName]: { count, lastLinkedAt } } } }
// A device can be linked to more than one person over time (e.g. a shared
// family tablet) — we keep every name it's ever been linked to, each with
// its own count, rather than overwriting with just the most recent one.
let deviceLinksMap = {};

async function loadRoster() {
  console.log("[roster] Loading roster");
  const snap = await getDocs(collection(db, "roster"));
  rosterList = snap.docs.map((d) => ({ name: d.id, ...d.data() }));
  rosterList.sort((a, b) => a.name.localeCompare(b.name));
  console.log(`[roster] Loaded ${rosterList.length} roster entries`);
  if (rosterCount) {
    rosterCount.textContent = `${rosterList.length} people in roster`;
  }
  // Keep the Edit-roster-member picker in step with whatever's actually on
  // the roster now, whether this reload came from an import, an add, an
  // edit, a delete, or a plain dashboard refresh.
  renderEditPersonOptions();
}

// ---------------------------------------------------------------------------
// Roster import — reads a private-roster-data.json file straight from the
// browser and writes each entry to Firestore's roster collection. Runs
// entirely client-side, authenticated as the signed-in admin; no Node/CLI
// needed. Safe to re-run: writes are keyed by name, so existing entries
// just get overwritten, not duplicated.
// ---------------------------------------------------------------------------
function setRosterStatus(message, kind) {
  // kind: "info" | "success" | "error" — makes the outcome unmissable
  // instead of a small hint line that's easy to skim past.
  rosterImportStatus.hidden = false;
  rosterImportStatus.textContent = message;
  rosterImportStatus.classList.remove("roster-status-success", "roster-status-error");
  if (kind === "success") rosterImportStatus.classList.add("roster-status-success");
  if (kind === "error") rosterImportStatus.classList.add("roster-status-error");
}

importRosterBtn.addEventListener("click", async () => {
  console.log("[roster import] Import button clicked");
  const file = rosterFileInput.files?.[0];

  if (!file) {
    console.warn("[roster import] No file selected");
    setRosterStatus("Choose a JSON file first.", "error");
    return;
  }

  console.log("[roster import] File selected:", file.name, file.size, "bytes");
  importRosterBtn.disabled = true;
  setRosterStatus("Reading file…", "info");

  try {
    const text = await file.text();
    console.log("[roster import] File read, length:", text.length);

    const people = JSON.parse(text);
    console.log("[roster import] Parsed JSON, entries:", Array.isArray(people) ? people.length : typeof people);

    if (!Array.isArray(people)) {
      throw new Error("Expected a JSON array of { name, email, phone, roles } objects.");
    }

    setRosterStatus(`Uploading ${people.length} entries…`, "info");

    let count = 0;
    for (let i = 0; i < people.length; i++) {
      const person = people[i];
      if (!person.name || !person.name.trim()) {
        console.warn(`[roster import] Skipping entry ${i + 1} of ${people.length}: missing name`);
        continue;
      }
      console.log(`[roster import] Writing entry ${i + 1} of ${people.length}`);
      await setDoc(doc(db, "roster", person.name.trim()), person, { merge: true });
      count++;
    }

    await loadRoster();
    console.log("[roster import] Done. Wrote", count, "entries. Roster now has", rosterList.length, "people.");
    setRosterStatus(`✓ Imported ${count} roster entries. Roster now has ${rosterList.length} people.`, "success");
  } catch (err) {
    console.error("[roster import] Failed:", err);
    setRosterStatus("Import failed: " + err.message, "error");
  } finally {
    importRosterBtn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Add roster member — writes a single person straight to Firestore's roster
// collection, no JSON file needed. Same write pattern as the file importer
// above (doc ID = the person's name, merge write so an existing entry with
// that name gets updated rather than duplicated), just driven by a form
// instead of a file.
// ---------------------------------------------------------------------------
function setAddPersonStatus(message, kind) {
  if (!addPersonStatus) return;
  addPersonStatus.hidden = false;
  addPersonStatus.textContent = message;
  addPersonStatus.classList.remove("roster-status-success", "roster-status-error");
  if (kind === "success") addPersonStatus.classList.add("roster-status-success");
  if (kind === "error") addPersonStatus.classList.add("roster-status-error");
}

addPersonForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  console.log("[add-person] Form submitted");

  const name = addPersonName?.value.trim();
  if (!name) {
    setAddPersonStatus("Enter a name first.", "error");
    return;
  }

  const email = addPersonEmail?.value.trim() || null;
  const phone = addPersonPhone?.value.trim() || null;
  const roles = Array.from(
    addPersonForm.querySelectorAll('input[name="addPersonRole"]:checked')
  ).map((cb) => cb.value);

  const alreadyExists = rosterList.some((p) => p.name === name);
  if (alreadyExists) {
    if (
      !confirm(`${name} is already on the roster. Overwrite their contact info and roles?`)
    ) {
      console.log("[add-person] Overwrite cancelled by admin");
      return;
    }
  }

  console.log(`[add-person] Saving ${name} (${roles.length} role(s))`);
  addPersonBtn.disabled = true;
  addPersonBtn.textContent = "Saving…";
  try {
    await setDoc(doc(db, "roster", name), { name, email, phone, roles }, { merge: true });
    await loadRoster();
    console.log(`[add-person] Saved. Roster now has ${rosterList.length} people.`);
    setAddPersonStatus(
      `✓ ${alreadyExists ? "Updated" : "Added"} ${name}. Roster now has ${rosterList.length} people.`,
      "success"
    );
    addPersonForm.reset();
  } catch (err) {
    console.error("[add-person] Failed to save:", err.message);
    setAddPersonStatus("Couldn't save that person: " + err.message, "error");
  } finally {
    addPersonBtn.disabled = false;
    addPersonBtn.textContent = "Add to roster";
  }
});

// ---------------------------------------------------------------------------
// Edit roster member — update or remove one person.
//
// The roster's doc ID *is* the person's name, which makes renaming more than
// a field update: it's a delete of the old doc plus a create of the new one.
// That also means any name already written into a schedule (schedules/{month}
// stores plain name strings) keeps the old spelling — the UI says so rather
// than silently leaving a mismatch. Device links are migrated automatically,
// since those are cheap to find and would otherwise quietly stop auto-linking
// that person's future submissions.
// ---------------------------------------------------------------------------
function setEditPersonStatus(message, kind) {
  if (!editPersonStatus) return;
  editPersonStatus.hidden = false;
  editPersonStatus.textContent = message;
  editPersonStatus.classList.remove("roster-status-success", "roster-status-error");
  if (kind === "success") editPersonStatus.classList.add("roster-status-success");
  if (kind === "error") editPersonStatus.classList.add("roster-status-error");
}

// Rebuilt from rosterList on every load. Preserves the current selection
// when the person still exists, so saving an edit doesn't bounce the form
// closed underneath you.
function renderEditPersonOptions() {
  if (!editPersonSelect) return;
  const previous = editPersonSelect.value;

  editPersonSelect.innerHTML = "";
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "— choose someone —";
  editPersonSelect.appendChild(blank);

  for (const person of rosterList) {
    const opt = document.createElement("option");
    opt.value = person.name;
    opt.textContent = person.name;
    editPersonSelect.appendChild(opt);
  }

  if (previous && rosterList.some((p) => p.name === previous)) {
    editPersonSelect.value = previous;
  } else if (previous) {
    // The person we had selected is gone (renamed or removed) — collapse
    // the form rather than leaving stale values sitting in the fields.
    if (editPersonForm) editPersonForm.hidden = true;
  }
}

// The name the currently-loaded form belongs to. Tracked separately from
// the name *input* so a rename knows which doc to delete.
let editingPersonName = null;

editPersonSelect?.addEventListener("change", () => {
  const name = editPersonSelect.value;
  if (!name) {
    editingPersonName = null;
    if (editPersonForm) editPersonForm.hidden = true;
    return;
  }

  const person = rosterList.find((p) => p.name === name);
  if (!person) return;

  console.log(`[edit-person] Loaded ${name} into the edit form`);
  editingPersonName = name;
  if (editPersonName) editPersonName.value = person.name || "";
  if (editPersonEmail) editPersonEmail.value = person.email || "";
  if (editPersonPhone) editPersonPhone.value = person.phone || "";
  editPersonForm
    ?.querySelectorAll('input[name="editPersonRole"]')
    .forEach((cb) => { cb.checked = Boolean(person.roles?.includes(cb.value)); });
  if (editPersonForm) editPersonForm.hidden = false;
  if (editPersonStatus) editPersonStatus.hidden = true;
});

// Points every device link that referenced `oldName` at `newName` instead,
// so a renamed person's devices keep auto-linking. Each deviceLinks doc
// holds a map of every name that device has been linked to, so this moves
// one key within that map rather than replacing the doc.
async function migrateDeviceLinksName(oldName, newName) {
  let moved = 0;
  for (const [deviceKey, record] of Object.entries(deviceLinksMap)) {
    const names = record?.names;
    if (!names || !(oldName in names)) continue;
    const updatedNames = { ...names };
    // If the device was somehow linked to both names already, keep the
    // higher count rather than clobbering one with the other.
    const existing = updatedNames[newName];
    const incoming = updatedNames[oldName];
    updatedNames[newName] =
      existing && existing.count > incoming.count ? existing : incoming;
    delete updatedNames[oldName];
    await setDoc(doc(db, "deviceLinks", deviceKey), { names: updatedNames });
    moved++;
  }
  if (moved) console.log(`[edit-person] Repointed ${moved} device link(s) to ${newName}`);
  return moved;
}

editPersonForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!editingPersonName) return;

  const newName = editPersonName?.value.trim();
  if (!newName) {
    setEditPersonStatus("Name can't be empty.", "error");
    return;
  }

  const email = editPersonEmail?.value.trim() || null;
  const phone = editPersonPhone?.value.trim() || null;
  const roles = Array.from(
    editPersonForm.querySelectorAll('input[name="editPersonRole"]:checked')
  ).map((cb) => cb.value);

  const isRename = newName !== editingPersonName;
  if (isRename) {
    if (rosterList.some((p) => p.name === newName)) {
      setEditPersonStatus(
        `${newName} is already on the roster. Pick a different name, or edit that entry instead.`,
        "error"
      );
      return;
    }
    if (
      !confirm(
        `Rename ${editingPersonName} to ${newName}?\n\n` +
          `Their roster entry moves to the new name and their linked devices follow. ` +
          `Sundays they're already assigned to will still show "${editingPersonName}" ` +
          `— you'd need to update those in the Schedule table by hand.`
      )
    ) {
      console.log("[edit-person] Rename cancelled by admin");
      return;
    }
  }

  console.log(`[edit-person] Saving ${editingPersonName}${isRename ? ` as ${newName}` : ""}`);
  editPersonSaveBtn.disabled = true;
  editPersonSaveBtn.textContent = "Saving…";
  try {
    if (isRename) {
      // Write the new doc first — if this fails we've lost nothing, whereas
      // deleting first would drop the record entirely on a failed write.
      await setDoc(doc(db, "roster", newName), { name: newName, email, phone, roles });
      await deleteDoc(doc(db, "roster", editingPersonName));
      await migrateDeviceLinksName(editingPersonName, newName);
      await loadDeviceLinks();
    } else {
      await setDoc(
        doc(db, "roster", newName),
        { name: newName, email, phone, roles },
        { merge: true }
      );
    }

    const previousName = editingPersonName;
    editingPersonName = newName;
    if (editPersonSelect) editPersonSelect.value = newName;
    await loadRoster();

    setEditPersonStatus(
      isRename
        ? `✓ Renamed ${previousName} to ${newName} and saved their details.`
        : `✓ Saved changes to ${newName}.`,
      "success"
    );
  } catch (err) {
    console.error("[edit-person] Failed to save:", err.message);
    setEditPersonStatus("Couldn't save those changes: " + err.message, "error");
  } finally {
    editPersonSaveBtn.disabled = false;
    editPersonSaveBtn.textContent = "Save changes";
  }
});

editPersonDeleteBtn?.addEventListener("click", async () => {
  if (!editingPersonName) return;
  const name = editingPersonName;

  if (
    !confirm(
      `Remove ${name} from the roster?\n\n` +
        `They'll stop appearing as an option when assigning roles. ` +
        `Sundays they're already assigned to keep their name until you change those by hand, ` +
        `and any availability they've already submitted is left alone.`
    )
  ) {
    console.log("[edit-person] Delete cancelled by admin");
    return;
  }

  console.log(`[edit-person] Removing ${name} from the roster`);
  editPersonDeleteBtn.disabled = true;
  editPersonDeleteBtn.textContent = "Removing…";
  try {
    await deleteDoc(doc(db, "roster", name));
    editingPersonName = null;
    if (editPersonSelect) editPersonSelect.value = "";
    if (editPersonForm) editPersonForm.hidden = true;
    await loadRoster();
    setEditPersonStatus(
      `✓ Removed ${name}. Roster now has ${rosterList.length} people.`,
      "success"
    );
  } catch (err) {
    console.error("[edit-person] Failed to remove:", err.message);
    setEditPersonStatus("Couldn't remove that person: " + err.message, "error");
  } finally {
    editPersonDeleteBtn.disabled = false;
    editPersonDeleteBtn.textContent = "Remove from roster";
  }
});

async function loadDeviceLinks() {
  console.log("[device-links] Loading device link records");
  const snap = await getDocs(collection(db, "deviceLinks"));
  deviceLinksMap = {};
  let migrated = 0;
  snap.docs.forEach((d) => {
    const data = d.data();
    // Normalize old single-name docs (from before multi-person devices
    // were supported) into the current { names: {...} } shape, so
    // previously-recorded links keep working.
    const names = { ...(data.names || {}) };
    if (data.rosterName && !names[data.rosterName]) {
      names[data.rosterName] = { count: data.linkCount || 1 };
      migrated++;
    }
    deviceLinksMap[d.id] = { names };
  });
  console.log(
    `[device-links] Loaded ${snap.docs.length} device records` +
      (migrated ? ` (migrated ${migrated} from old format)` : "")
  );
}

async function loadResponsesForMonth(month) {
  console.log(`[responses] Querying responses for month ${month}`);
  const q = query(collection(db, "responses"), where("month", "==", month));
  const snap = await getDocs(q);
  const responses = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  console.log(`[responses] Query returned ${responses.length} responses; fetching metadata for each`);

  // Fetch each response's metadata doc in parallel (same ID, separate
  // collection — see submissionMeta rules/design).
  const metas = await Promise.all(
    responses.map((r) =>
      getDoc(doc(db, "submissionMeta", r.id)).then((snap) => (snap.exists() ? snap.data() : null))
    )
  );
  const metaHits = metas.filter(Boolean).length;
  console.log(`[responses] Metadata found for ${metaHits} of ${responses.length} responses`);

  return responses.map((r, i) => ({ ...r, meta: metas[i] }));
}

// ---------------------------------------------------------------------------
// Linking
// ---------------------------------------------------------------------------
async function applyLink(responseId, rosterName, linkStatus, deviceKey) {
  console.log(`[link] Writing ${linkStatus} link for response ${responseId}`);
  await updateDoc(doc(db, "responses", responseId), {
    linkedRosterName: rosterName,
    linkStatus,
    linkedAt: serverTimestamp(),
  });
  console.log(`[link] Response ${responseId} updated`);

  if (deviceKey) {
    // Nested merge: only this person's entry under `names` is touched,
    // so a device already linked to someone else keeps that entry too —
    // a device can be remembered as belonging to more than one person.
    console.log("[link] Updating device link record for this device");
    await setDoc(
      doc(db, "deviceLinks", deviceKey),
      {
        names: {
          [rosterName]: {
            count: increment(1),
            lastLinkedAt: serverTimestamp(),
          },
        },
        lastLinkedAt: serverTimestamp(),
      },
      { merge: true }
    );
    console.log("[link] Device link record updated");
  } else {
    console.log("[link] No device key on this response; skipping device link update");
  }
}

// Runs against whatever is currently loaded; auto-links confident matches
// and leaves the rest for manual review via the dropdown.
async function runAutoLink(items) {
  console.log(`[auto-link] Scanning ${items.length} responses for auto-link candidates`);
  let autoCount = 0;
  let skippedNoLink = 0;
  let skippedNoDevice = 0;
  let suggestedCount = 0;

  for (const item of items) {
    if (item.linkedRosterName) {
      skippedNoLink++;
      continue;
    }
    const deviceKey = item.meta?.deviceKey;
    if (!deviceKey) {
      skippedNoDevice++;
      continue;
    }
    const learned = deviceLinksMap[deviceKey];
    const candidateNames = learned ? Object.keys(learned.names || {}) : [];
    if (candidateNames.length === 0) continue;

    // A device can have been linked to more than one person (e.g. a
    // shared family tablet) — compare the typed name against everyone
    // that device has ever been linked to, and go with whichever is the
    // closest match, not just whoever was linked most recently.
    let best = null;
    for (const name of candidateNames) {
      const sim = nameSimilarity(item.rawName, name);
      if (!best || sim > best.sim) best = { name, sim };
    }

    // Relative sanity check: does someone else in the WHOLE roster (not
    // just this device's history) fit the typed name meaningfully better?
    // If so, the device-history match is probably a false positive (e.g.
    // a shared device previously linked to a different person with a
    // similar name) — don't auto-link it, and suggest the better-fitting
    // person instead.
    const rosterBest = findBestRosterMatch(item.rawName, best.name);
    const betterElsewhere = rosterBest && rosterBest.sim > best.sim + RELATIVE_PENALTY_MARGIN;

    const pct = Math.round(best.sim * 100);
    if (best.sim >= AUTO_LINK_THRESHOLD && !betterElsewhere) {
      console.log(`[auto-link] Response ${item.id}: auto-linking (${pct}% match against ${candidateNames.length} known device name(s))`);
      await applyLink(item.id, best.name, "auto", deviceKey);
      item.linkedRosterName = best.name;
      item.linkStatus = "auto";
      autoCount++;
    } else if (betterElsewhere) {
      // Surface the better-fitting roster name as the suggestion instead
      // of the device-history one that lost the comparison.
      const bestPct = Math.round(rosterBest.sim * 100);
      console.log(`[auto-link] Response ${item.id}: device match (${pct}%) beaten by a better roster-wide match (${bestPct}%), suggesting that instead`);
      item._suggestedName = rosterBest.name;
      item._suggestedSimilarity = rosterBest.sim;
      item._suggestionReason = "roster";
      suggestedCount++;
    } else {
      // Below threshold for every candidate: surface as an informational
      // hint only — the response stays unlinked (nothing written,
      // dropdown stays blank). The admin sees the typed name and this
      // hint side by side and picks manually.
      console.log(`[auto-link] Response ${item.id}: best match ${pct}% is below threshold, leaving unlinked with a hint`);
      item._suggestedName = best.name;
      item._suggestedSimilarity = best.sim;
      item._suggestionReason = "device";
      suggestedCount++;
    }
  }

  console.log(
    `[auto-link] Done: ${autoCount} auto-linked, ${suggestedCount} suggested only, ` +
      `${skippedNoLink} already linked, ${skippedNoDevice} had no device key`
  );
  return autoCount;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function formatTimestamp(ts) {
  if (!ts?.toDate) return "—";
  return ts.toDate().toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

// `suggestedName` is a best-guess match (see the threshold logic in
// runAutoLink) — confirmed or not. Split into two <optgroup>s so it's
// visually obvious which one is the suggestion: "Suggested" up top, then
// every other roster member below. The suggested person's option lives
// ONLY inside the Suggested group — never duplicated into, or entirely
// missing from, the roster list below — so there is always exactly one
// <option> with that value, whichever group it's showing in, and the
// dropdown can never end up with no matching option to select. (An earlier
// version tried to skip the suggested name out of the main list only when
// it was still unconfirmed, which meant a confirmed selection matched no
// option anywhere and silently reverted to "— unlinked —".)
function renderRosterOptions(selectEl, selectedName, suggestedName) {
  selectEl.innerHTML = "";

  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "— unlinked —";
  selectEl.appendChild(blank);

  if (suggestedName) {
    const suggestedGroup = document.createElement("optgroup");
    suggestedGroup.label = "Suggested";
    const opt = document.createElement("option");
    opt.value = suggestedName;
    opt.textContent = suggestedName;
    if (suggestedName === selectedName) opt.selected = true;
    suggestedGroup.appendChild(opt);
    selectEl.appendChild(suggestedGroup);
  }

  const otherGroup = suggestedName ? document.createElement("optgroup") : selectEl;
  if (suggestedName) otherGroup.label = "All other roster members";

  for (const person of rosterList) {
    if (suggestedName && person.name === suggestedName) continue; // already in Suggested group
    const opt = document.createElement("option");
    opt.value = person.name;
    opt.textContent = person.name;
    if (person.name === selectedName) opt.selected = true;
    otherGroup.appendChild(opt);
  }
  if (suggestedName) selectEl.appendChild(otherGroup);
}

function renderChips(responses, month) {
  const wrap = document.createElement("div");
  wrap.className = "chip-list";
  for (const r of responses || []) {
    if (!r.date?.startsWith(month)) continue;
    const chip = document.createElement("span");
    chip.className = `chip ${r.status}`;
    const day = r.date.slice(8, 10);
    chip.textContent = `${day}: ${r.status}`;
    wrap.appendChild(chip);
  }
  return wrap;
}

function renderMetaCell(meta) {
  if (!meta) return "—";
  const lines = [
    meta.deviceType || "?",
    [meta.city, meta.region, meta.country].filter(Boolean).join(", ") || null,
    meta.ip || null,
    meta.deviceKey ? `key: ${meta.deviceKey.slice(0, 8)}…` : null,
  ].filter(Boolean);
  return lines.join("\n");
}

function renderTable(items, month) {
  console.log(`[render] Rendering responses table: ${items.length} rows for ${month}`);
  responsesBody.innerHTML = "";
  emptyState.hidden = items.length > 0;

  for (const item of items) {
    const tr = document.createElement("tr");

    const submittedTd = document.createElement("td");
    submittedTd.textContent = formatTimestamp(item.submittedAt);
    tr.appendChild(submittedTd);

    const nameTd = document.createElement("td");
    nameTd.textContent = item.rawName || "—";
    tr.appendChild(nameTd);

    const linkTd = document.createElement("td");
    const select = document.createElement("select");
    select.className = "link-select";
    // Only a confirmed link preselects the dropdown. A below-threshold
    // suggestion never does — it stays genuinely unlinked until the admin
    // actively picks someone, which matters most when a device is shared
    // by two different people (spouses, a family tablet, etc.): a weak
    // match there would otherwise silently point at the wrong person.
    renderRosterOptions(select, item.linkedRosterName || "", item._suggestedName || null);

    const badge = document.createElement("span");
    badge.className = "link-badge";
    if (item.linkedRosterName) {
      badge.classList.add(item.linkStatus === "auto" ? "auto" : "manual");
      badge.textContent = item.linkStatus === "auto" ? "Auto-linked" : "Linked";
    } else {
      badge.classList.add("unlinked");
      badge.textContent = "Unlinked";
    }

    let suggestionHint = null;
    if (!item.linkedRosterName && item._suggestedName) {
      suggestionHint = document.createElement("span");
      suggestionHint.className = "suggestion-hint";
      const pct = Math.round((item._suggestedSimilarity || 0) * 100);
      suggestionHint.textContent =
        item._suggestionReason === "roster"
          ? `"${item._suggestedName}" (${pct}% name match) fits better than this device's linking history — pick manually if that's right.`
          : `This device was last linked to "${item._suggestedName}" (${pct}% name match) — pick manually if that's right.`;
    }

    select.addEventListener("change", async () => {
      console.log(`[link] Dropdown changed for response ${item.id}`);
      const newName = select.value || null;
      const previousName = item.linkedRosterName || "";

      // Sanity checks: warn (don't silently block) if either —
      //  (a) the typed name doesn't look much like the roster name being
      //      picked (catches fat-finger dropdown mistakes), or
      //  (b) some OTHER roster name fits the typed name meaningfully
      //      better (catches picking "Mike Rallo" when "Mary Rallo" — an
      //      exact match — was sitting right there in the dropdown).
      if (newName) {
        const sim = nameSimilarity(item.rawName, newName);
        const rosterBest = findBestRosterMatch(item.rawName, newName);
        const betterElsewhere = rosterBest && rosterBest.sim > sim + RELATIVE_PENALTY_MARGIN;

        if (sim < MANUAL_LINK_WARN_THRESHOLD || betterElsewhere) {
          const pct = Math.round(sim * 100);
          console.log(
            `[link] Response ${item.id}: selection needs confirmation ` +
              `(${pct}% match${betterElsewhere ? ", better match exists elsewhere" : ""})`
          );
          let message = `"${item.rawName}" doesn't look much like "${newName}" (similarity ${pct}%).`;
          if (betterElsewhere) {
            const bestPct = Math.round(rosterBest.sim * 100);
            message = `"${item.rawName}" looks like a better match for "${rosterBest.name}" (${bestPct}%) than "${newName}" (${pct}%).`;
          }
          const proceed = confirm(message + " Link anyway?");
          if (!proceed) {
            console.log(`[link] Response ${item.id}: selection cancelled by admin`);
            select.value = previousName;
            return;
          }
          console.log(`[link] Response ${item.id}: selection confirmed by admin despite warning`);
        }
      }

      select.disabled = true;
      try {
        if (newName) {
          console.log(`[link] Response ${item.id}: saving manual link`);
          await applyLink(item.id, newName, "manual", item.meta?.deviceKey);
          item.linkedRosterName = newName;
          item.linkStatus = "manual";
        } else {
          console.log(`[link] Response ${item.id}: clearing link`);
          await updateDoc(doc(db, "responses", item.id), {
            linkedRosterName: null,
            linkStatus: null,
            linkedAt: serverTimestamp(),
          });
          item.linkedRosterName = null;
          item.linkStatus = null;
          console.log(`[link] Response ${item.id}: link cleared`);
        }
        renderAll(items, month);
      } catch (err) {
        console.error(`[link] Response ${item.id}: failed to save link change:`, err.message);
        dashboardError.textContent = "Failed to save link: " + err.message;
        dashboardError.hidden = false;
      } finally {
        select.disabled = false;
      }
    });

    linkTd.appendChild(select);
    linkTd.appendChild(document.createElement("br"));
    linkTd.appendChild(badge);
    if (suggestionHint) {
      linkTd.appendChild(document.createElement("br"));
      linkTd.appendChild(suggestionHint);
    }
    tr.appendChild(linkTd);

    const availTd = document.createElement("td");
    availTd.appendChild(renderChips(item.responses, month));
    tr.appendChild(availTd);

    const notesTd = document.createElement("td");
    notesTd.className = "notes-cell";
    notesTd.textContent = item.notes || "—";
    tr.appendChild(notesTd);

    const metaTd = document.createElement("td");
    metaTd.className = "meta-cell";
    metaTd.style.whiteSpace = "pre-line";
    metaTd.textContent = renderMetaCell(item.meta);
    tr.appendChild(metaTd);

    const actionsTd = document.createElement("td");
    const delBtn = document.createElement("button");
    delBtn.className = "delete-btn";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", async () => {
      console.log(`[delete] Delete requested for response ${item.id}`);
      if (!confirm(`Delete this submission from "${item.rawName}"? This can't be undone.`)) {
        console.log(`[delete] Response ${item.id}: cancelled by admin`);
        return;
      }
      try {
        console.log(`[delete] Response ${item.id}: deleting response document`);
        await deleteDoc(doc(db, "responses", item.id));
        console.log(`[delete] Response ${item.id}: deleting metadata document`);
        await deleteDoc(doc(db, "submissionMeta", item.id)).catch((err) => {
          console.warn(`[delete] Response ${item.id}: metadata delete failed (may not have existed):`, err.message);
        });
        console.log(`[delete] Response ${item.id}: deleted, refreshing dashboard`);
        await refreshDashboard();
      } catch (err) {
        console.error(`[delete] Response ${item.id}: delete failed:`, err.message);
        dashboardError.textContent = "Failed to delete: " + err.message;
        dashboardError.hidden = false;
      }
    });
    actionsTd.appendChild(delBtn);
    tr.appendChild(actionsTd);

    responsesBody.appendChild(tr);
  }
}

function renderSummary(items) {
  const total = items.length;
  const auto = items.filter((i) => i.linkStatus === "auto").length;
  const manual = items.filter((i) => i.linkStatus === "manual").length;
  const unlinked = total - auto - manual;
  console.log(`[render] Rendering summary line: ${total} total, ${auto} auto, ${manual} manual, ${unlinked} unlinked`);
  summaryLine.textContent =
    `${total} submission${total === 1 ? "" : "s"} — ` +
    `${auto} auto-linked, ${manual} manually linked, ${unlinked} unlinked.`;
}

// ---------------------------------------------------------------------------
// Weekly roster summary — "who do I have, per role, per Sunday"
// ---------------------------------------------------------------------------
// Role configuration now lives in roles.js — see the import at the top.

function pad2(n) {
  return String(n).padStart(2, "0");
}

// ---------------------------------------------------------------------------
// Availability month
//
// Which month the public form asks about used to be a constant in config.js,
// which meant opening a new month was a code edit plus a redeploy. It now
// lives in Firestore in two docs:
//
//   config/site         { activeMonth: "2026-08" }   <- what the form reads
//   months/{YYYY-MM}    { month, weeks: [ ... ] }    <- that month's Sundays
//
// Both are publicly readable (the form needs them before anyone signs in)
// and admin-only to write. Titles are generated from the Church calendar by
// liturgical.js and are hand-editable here before they go live.
//
// Each week also carries a `preCana` flag and a `published` flag. Both live
// on the same publicly readable document as everything else here (rather
// than a separate admin-only doc) — the public form simply never reads or
// renders those fields, the same way it already ignores anything else in a
// week's entry it doesn't use. `published` is what the public schedule page
// (schedule.html) checks before showing a date's role assignments — see the
// Schedule section below for the toggle. Note this means the values aren't
// hidden from someone poking at the Firestore request directly, only from
// the page itself; if that ever needs to be a hard guarantee rather than
// "not displayed," it would need to move back to its own admin-only
// document.
// ---------------------------------------------------------------------------
let activeMonth = null;
let currentMonthWeeks = []; // [{ date, label, title, usccbUrl, preCana, published }]

function setMonthStatus(message, kind) {
  if (!monthStatus) return;
  monthStatus.hidden = false;
  monthStatus.textContent = message;
  monthStatus.classList.remove("roster-status-success", "roster-status-error");
  if (kind === "success") monthStatus.classList.add("roster-status-success");
  if (kind === "error") monthStatus.classList.add("roster-status-error");
}

// Thin wrapper so the ~20 call sites below keep the "(none)" placeholder
// this page has always shown for a month that isn't set.
function monthLabel(yearMonth) {
  return yearMonth ? monthLabelLong(yearMonth) : "(none)";
}

async function loadActiveMonth() {
  console.log("[months] Loading active month from config/site");
  const snap = await getDoc(doc(db, "config", "site"));
  activeMonth = snap.exists() ? snap.data().activeMonth || null : null;
  console.log(`[months] Active month is ${activeMonth || "(not set)"}`);
}

async function loadMonthWeeks(month) {
  console.log(`[months] Loading weeks for ${month}`);
  const snap = await getDoc(doc(db, "months", month));
  currentMonthWeeks =
    snap.exists() && Array.isArray(snap.data().weeks) ? snap.data().weeks : [];
  console.log(`[months] Loaded ${currentMonthWeeks.length} weeks for ${month}`);
}

async function writeMonthWeeks(month, weeks) {
  console.log(`[months] Writing ${weeks.length} weeks for ${month}`);
  await setDoc(
    doc(db, "months", month),
    { month, weeks, updatedAt: serverTimestamp() },
    { merge: true }
  );
  currentMonthWeeks = weeks;
  console.log(`[months] Weeks for ${month} saved`);
}

// ---------------------------------------------------------------------------
// Role templates
//
// Most dates use the standard three roles. The Triduum doesn't, and its role
// sets recur every year — so they're stored once in `roleTemplates` and
// applied to a date, rather than retyped each Holy Week.
//
// Applying a template SNAPSHOTS its roles onto the week. Editing the template
// afterwards must not rewrite what happened at a Vigil two years ago.
// ---------------------------------------------------------------------------
let roleTemplates = []; // [{ id, name, roles: [{name, slots}] }]

async function loadRoleTemplates() {
  try {
    const snap = await getDocs(collection(db, "roleTemplates"));
    roleTemplates = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    roleTemplates.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    console.log(`[roles] Loaded ${roleTemplates.length} role template(s)`);
    renderTemplateSelect(editingTemplateId || "");
  } catch (err) {
    // Non-fatal: without templates every date just uses the standard roles.
    console.warn("[roles] Couldn't load role templates:", err.message);
    roleTemplates = [];
  }
}

function describeRoles(week) {
  const roles = rolesForWeek(week);
  return roles.map((r) => (r.slots > 1 ? `${r.name} x${r.slots}` : r.name)).join(", ");
}

// Writes a template's roles onto one week — or clears them, restoring the
// standard set.
async function applyRoleTemplate(month, date, templateId) {
  const template = roleTemplates.find((t) => t.id === templateId);
  const updated = currentMonthWeeks.map((w) => {
    if (w.date !== date) return w;
    if (!templateId) {
      const { roles, ...rest } = w; // drop the field entirely
      return rest;
    }
    // Snapshot, not a reference to the template.
    return { ...w, roles: (template?.roles || []).map((r) => ({ ...r })) };
  });

  await writeMonthWeeks(month, updated);
  renderMonthWeeks(month);
  // The schedule grid's rows are derived from the month's roles, so it has
  // to be rebuilt too or the new role simply wouldn't appear.
  renderSchedule(currentItems, month);
  setMonthStatus(
    templateId
      ? `Applied “${template?.name || "template"}” to ${date}.`
      : `${date} is back to the standard roles.`,
    "success"
  );
}

function renderMonthWeeks(month) {
  if (!monthWeeksBody) return;
  monthWeeksBody.innerHTML = "";

  // Shown in the collapsed header, same idea as the roster count — so the
  // card is still useful at a glance without opening it.
  if (monthsSummaryMeta) {
    const weekCount = currentMonthWeeks.length;
    const liveTag = activeMonth === month && weekCount ? " · live" : "";
    monthsSummaryMeta.textContent = month
      ? `${monthLabel(month)} · ${weekCount} week${weekCount === 1 ? "" : "s"}${liveTag}`
      : "";
  }

  if (activeMonthLine) {
    if (!activeMonth) {
      activeMonthLine.textContent =
        "No month is open to the parish right now — the public form is showing a “check back soon” message.";
    } else if (activeMonth === month) {
      activeMonthLine.textContent = `${monthLabel(month)} is live on the public form.`;
    } else {
      activeMonthLine.textContent = `Currently live on the public form: ${monthLabel(
        activeMonth
      )}. You're viewing ${monthLabel(month)}.`;
    }
  }

  if (setActiveBtn) {
    const alreadyLive = activeMonth === month;
    setActiveBtn.disabled = alreadyLive || currentMonthWeeks.length === 0;
    setActiveBtn.textContent = alreadyLive ? "Already live" : "Open to the parish";
  }

  if (!currentMonthWeeks.length) {
    if (monthWeeksEmpty) monthWeeksEmpty.hidden = false;
    console.log(`[render] Month ${month} has no weeks yet`);
    return;
  }
  if (monthWeeksEmpty) monthWeeksEmpty.hidden = true;

  console.log(`[render] Rendering ${currentMonthWeeks.length} weeks for ${month}`);

  currentMonthWeeks.forEach((week, index) => {
    const tr = document.createElement("tr");
    if (week.custom) tr.className = "custom-day-row";

    const dateTd = document.createElement("td");
    dateTd.className = "week-date-cell";
    dateTd.appendChild(document.createTextNode(week.label || week.date));
    if (week.custom) {
      const badge = document.createElement("span");
      badge.className = "custom-day-badge";
      badge.textContent = "Custom";
      dateTd.appendChild(badge);
    }
    tr.appendChild(dateTd);

    // Title is a live-editable field. Blur (not keystroke) triggers the save,
    // so typing doesn't fire a write per character.
    const titleTd = document.createElement("td");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "week-title-input";
    input.value = week.title || "";
    input.placeholder = "e.g. Fifteenth Sunday in Ordinary Time";
    input.addEventListener("change", async () => {
      const newTitle = input.value.trim();
      if (newTitle === (week.title || "")) return;
      console.log(`[months] Title edited for ${week.date}`);
      const updated = currentMonthWeeks.map((w, i) =>
        i === index ? { ...w, title: newTitle } : w
      );
      try {
        await writeMonthWeeks(month, updated);
        setMonthStatus(`Saved the title for ${week.label || week.date}.`, "success");
      } catch (err) {
        console.error(`[months] Failed to save title for ${week.date}:`, err.message);
        setMonthStatus("Couldn't save that title: " + err.message, "error");
      }
    });
    titleTd.appendChild(input);
    tr.appendChild(titleTd);

    // Direct link to the USCCB page for that date, so a title can be
    // eyeballed against the source in one click.
    const linkTd = document.createElement("td");
    const link = document.createElement("a");
    link.href = week.usccbUrl || "#";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "usccb-link";
    link.textContent = "USCCB ↗";
    linkTd.appendChild(link);
    tr.appendChild(linkTd);

    // Roles for this date. Blank means the standard three; picking a
    // template swaps in that liturgy's own set.
    const rolesTd = document.createElement("td");
    rolesTd.className = "roles-cell";
    const rolesSelect = document.createElement("select");
    rolesSelect.className = "roles-select";
    const standardOpt = document.createElement("option");
    standardOpt.value = "";
    standardOpt.textContent = "Standard";
    rolesSelect.appendChild(standardOpt);
    for (const t of roleTemplates) {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = t.name || t.id;
      rolesSelect.appendChild(opt);
    }
    // A week carries a snapshot rather than a template id, so match on the
    // role list instead — and fall back to showing it as custom if the
    // template has since been edited away from what was applied.
    if (hasCustomRoles(week)) {
      const current = JSON.stringify(roleNamesForWeek(week));
      const match = roleTemplates.find(
        (t) => JSON.stringify((t.roles || []).map((r) => r.name)) === current
      );
      if (match) {
        rolesSelect.value = match.id;
      } else {
        const customOpt = document.createElement("option");
        customOpt.value = "__custom__";
        customOpt.textContent = "Custom";
        rolesSelect.appendChild(customOpt);
        rolesSelect.value = "__custom__";
      }
    }
    rolesSelect.addEventListener("change", async () => {
      const value = rolesSelect.value;
      if (value === "__custom__") return; // not a real choice
      rolesSelect.disabled = true;
      try {
        await applyRoleTemplate(month, week.date, value);
      } catch (err) {
        console.error(`[roles] Failed to apply template to ${week.date}:`, err.message);
        setMonthStatus("Couldn't change the roles: " + err.message, "error");
      } finally {
        rolesSelect.disabled = false;
      }
    });
    rolesTd.appendChild(rolesSelect);
    if (hasCustomRoles(week)) {
      const summary = document.createElement("span");
      summary.className = "roles-summary";
      summary.textContent = describeRoles(week);
      rolesTd.appendChild(summary);
    }
    tr.appendChild(rolesTd);

    // Pre-Cana toggle. Saved as a `preCana` field on this week's own entry
    // in months/{month} — the public form just never reads or shows it.
    const preCanaTd = document.createElement("td");
    preCanaTd.className = "pre-cana-cell";
    const preCanaLabel = document.createElement("label");
    preCanaLabel.className = "pre-cana-toggle";
    const preCanaCheckbox = document.createElement("input");
    preCanaCheckbox.type = "checkbox";
    preCanaCheckbox.checked = Boolean(week.preCana);
    preCanaCheckbox.addEventListener("change", async () => {
      const value = preCanaCheckbox.checked;
      console.log(`[months] Pre-Cana edited for ${week.date}: ${value}`);
      const updated = currentMonthWeeks.map((w, i) =>
        i === index ? { ...w, preCana: value } : w
      );
      preCanaCheckbox.disabled = true;
      try {
        await writeMonthWeeks(month, updated);
        setMonthStatus(
          `Marked ${week.label || week.date} as ${value ? "" : "not "}a Pre-Cana weekend.`,
          "success"
        );
      } catch (err) {
        console.error(`[months] Failed to save Pre-Cana flag for ${week.date}:`, err.message);
        setMonthStatus("Couldn't save that: " + err.message, "error");
        preCanaCheckbox.checked = !value; // revert on failure
      } finally {
        preCanaCheckbox.disabled = false;
      }
    });
    preCanaLabel.appendChild(preCanaCheckbox);
    preCanaLabel.appendChild(document.createTextNode(" Pre-Cana"));
    preCanaTd.appendChild(preCanaLabel);
    tr.appendChild(preCanaTd);

    // Only custom-added days can be removed here — the regular Sundays are
    // meant to be persistent (and "Reset schedule" regenerates them anyway,
    // so removing one individually isn't a supported flow).
    const removeTd = document.createElement("td");
    if (week.custom) {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "remove-day-btn";
      removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", async () => {
        if (!confirm(`Remove ${week.label || week.date} from ${monthLabel(month)}?`)) return;
        console.log(`[months] Removing custom day ${week.date}`);
        const updated = currentMonthWeeks.filter((w, i) => i !== index);
        try {
          await writeMonthWeeks(month, updated);
          renderMonthWeeks(month);
          setMonthStatus(`Removed ${week.label || week.date}.`, "success");
        } catch (err) {
          console.error(`[months] Failed to remove ${week.date}:`, err.message);
          setMonthStatus("Couldn't remove that day: " + err.message, "error");
        }
      });
      removeTd.appendChild(removeBtn);
    }
    tr.appendChild(removeTd);

    monthWeeksBody.appendChild(tr);
  });
}

// Flips a single date's `published` flag (see the Publish button in the
// Schedule table below) and saves it. Kept separate from the rest of
// renderMonthWeeks/writeMonthWeeks callers since it's triggered from the
// Schedule section, not the Availability month table.
async function toggleWeekPublished(month, date) {
  const week = currentMonthWeeks.find((w) => w.date === date);
  if (!week) return;
  const value = !week.published;
  console.log(`[schedule] Publish toggled for ${date}: ${value}`);
  const updated = currentMonthWeeks.map((w) =>
    w.date === date ? { ...w, published: value } : w
  );
  try {
    await writeMonthWeeks(month, updated);
    setScheduleStatus(
      `${value ? "Published" : "Unpublished"} ${week.label || date} on the public schedule page.`,
      "success"
    );
  } catch (err) {
    console.error(`[schedule] Failed to save publish flag for ${date}:`, err.message);
    setScheduleStatus("Couldn't save that: " + err.message, "error");
  }
}

// The dates the schedule and weekly summary key everything off — every
// Sunday plus any custom days an admin has added (a holy day around
// Christmas or Easter, say). This used to be calculated straight from the
// calendar (every Sunday in the month, nothing else), which meant a custom
// day added to the Availability month table simply couldn't show up in the
// schedule or summary. Now it's read straight from currentMonthWeeks — the
// same list the table above renders from — so whatever's actually in that
// list is what gets scheduled. Relies on currentMonthWeeks already being
// loaded for the month in question (see refreshDashboard's load order).
function getMonthWeekDates() {
  return currentMonthWeeks.map((w) => w.date).slice().sort();
}

// Whether every summary cell is pinned open (via the "Expand all" button).
// Persists across re-renders (auto-link runs, month switches) until toggled
// off, so a busy admin session doesn't keep collapsing itself.
let weeklySummaryExpanded = false;

// Small yes/maybe count chips shown as a cell's always-visible summary line
// — reuses the same .chip styling already used for status pills elsewhere,
// so a cell with e.g. 12 people reads as "9 yes · 3 maybe" instead of a
// wall of names.
function buildSummaryCountChips(matches) {
  const wrap = document.createElement("span");
  wrap.className = "summary-count-chips";
  const yesCount = matches.filter((m) => m.status === "yes").length;
  const maybeCount = matches.filter((m) => m.status === "maybe").length;
  if (yesCount) {
    const chip = document.createElement("span");
    chip.className = "chip yes";
    chip.textContent = `${yesCount} yes`;
    wrap.appendChild(chip);
  }
  if (maybeCount) {
    const chip = document.createElement("span");
    chip.className = "chip maybe";
    chip.textContent = `${maybeCount} maybe`;
    wrap.appendChild(chip);
  }
  return wrap;
}

function renderWeeklySummary(items, month) {
  if (!weeklySummaryHead || !weeklySummaryBody) return;

  const sundays = getMonthWeekDates(); // Sundays + any custom days added
  console.log(`[render] Rendering weekly summary: ${ROLE_LIST.length} roles x ${sundays.length} date(s)`);
  const rosterByName = new Map(rosterList.map((p) => [p.name, p]));

  weeklySummaryHead.innerHTML = "";
  const roleTh = document.createElement("th");
  roleTh.textContent = "Role";
  weeklySummaryHead.appendChild(roleTh);
  for (const date of sundays) {
    const th = document.createElement("th");
    th.textContent = formatShortDate(date);
    weeklySummaryHead.appendChild(th);
  }

  weeklySummaryBody.innerHTML = "";

  // One row per role used anywhere this month, so Holy Week's extra roles
  // appear alongside the usual three.
  const summaryWeekByDate = new Map(currentMonthWeeks.map((w) => [w.date, w]));
  for (const role of unionOfRoles(sundays.map((d) => summaryWeekByDate.get(d) || {}))) {
    const tr = document.createElement("tr");
    const roleTd = document.createElement("td");
    roleTd.className = "role-cell";
    roleTd.textContent = role;
    tr.appendChild(roleTd);

    for (const date of sundays) {
      const td = document.createElement("td");
      const matches = [];

      for (const item of items) {
        if (!item.linkedRosterName) continue;
        const person = rosterByName.get(item.linkedRosterName);
        if (!person?.roles?.includes(role)) continue;
        const resp = (item.responses || []).find((r) => r.date === date);
        if (!resp || resp.status === "no") continue;
        matches.push({ name: item.linkedRosterName, status: resp.status });
      }

      if (matches.length === 0) {
        const empty = document.createElement("span");
        empty.className = "summary-empty";
        empty.textContent = "—";
        td.appendChild(empty);
      } else {
        matches.sort((a, b) => a.name.localeCompare(b.name));

        // A collapsible cell: the count chips are always visible, the full
        // name list only renders when opened — either by clicking that one
        // cell, or all at once via the "Expand all" header button. Native
        // <details>/<summary> keeps this keyboard-accessible with no extra
        // JS for the open/close behavior itself.
        const details = document.createElement("details");
        details.className = "summary-cell";
        details.open = weeklySummaryExpanded;

        const summary = document.createElement("summary");
        summary.appendChild(buildSummaryCountChips(matches));
        details.appendChild(summary);

        const list = document.createElement("div");
        list.className = "summary-name-list";
        for (const m of matches) {
          const span = document.createElement("span");
          span.className = `summary-name ${m.status}`;
          span.textContent = m.status === "maybe" ? `${m.name} (maybe)` : m.name;
          list.appendChild(span);
        }
        details.appendChild(list);
        td.appendChild(details);
      }
      tr.appendChild(td);
    }
    weeklySummaryBody.appendChild(tr);
  }

  // Unlinked-but-answered row, so you don't miss someone who hasn't been
  // linked to a roster identity yet. Same collapsible treatment, but shows
  // the raw typed names (there's no roster identity yet to show instead) so
  // you can tell at a glance who still needs linking.
  const unlinkedTr = document.createElement("tr");
  const unlinkedLabelTd = document.createElement("td");
  unlinkedLabelTd.className = "role-cell";
  unlinkedLabelTd.textContent = "Unlinked";
  unlinkedTr.appendChild(unlinkedLabelTd);

  for (const date of sundays) {
    const td = document.createElement("td");
    const matches = items
      .filter((item) => {
        if (item.linkedRosterName) return false;
        const resp = (item.responses || []).find((r) => r.date === date);
        return resp && resp.status !== "no";
      })
      .map((item) => {
        const resp = (item.responses || []).find((r) => r.date === date);
        return { name: item.rawName || "(no name typed)", status: resp.status };
      });

    if (matches.length === 0) {
      const empty = document.createElement("span");
      empty.className = "summary-empty";
      empty.textContent = "—";
      td.appendChild(empty);
    } else {
      matches.sort((a, b) => a.name.localeCompare(b.name));

      const details = document.createElement("details");
      details.className = "summary-cell";
      details.open = weeklySummaryExpanded;

      const summary = document.createElement("summary");
      const chip = document.createElement("span");
      chip.className = "chip unlinked";
      chip.textContent = `${matches.length} unlinked`;
      summary.appendChild(chip);
      details.appendChild(summary);

      const list = document.createElement("div");
      list.className = "summary-name-list";
      for (const m of matches) {
        const span = document.createElement("span");
        span.className = `summary-name ${m.status}`;
        span.textContent = m.status === "maybe" ? `${m.name} (maybe)` : m.name;
        list.appendChild(span);
      }
      details.appendChild(list);
      td.appendChild(details);
    }
    unlinkedTr.appendChild(td);
  }
  weeklySummaryBody.appendChild(unlinkedTr);
}

toggleSummaryDetailBtn?.addEventListener("click", () => {
  weeklySummaryExpanded = !weeklySummaryExpanded;
  console.log(`[render] Weekly summary expand-all set to ${weeklySummaryExpanded}`);
  toggleSummaryDetailBtn.textContent = weeklySummaryExpanded ? "Collapse all" : "Expand all";
  // Toggle the already-rendered cells directly rather than re-rendering —
  // instant, and doesn't disturb anything else on the page.
  document
    .querySelectorAll("#weeklySummaryBody details.summary-cell")
    .forEach((el) => { el.open = weeklySummaryExpanded; });
});

// ---------------------------------------------------------------------------
// Schedule — turns "who's available" into actual role assignments.
//
// Stored in Firestore at schedules/{month}, shaped as:
//   { [date]: { [role]: [name|null, name|null, ...] } }
// Each role's array length matches ROLE_SLOTS[role] (or is longer if the
// slot count was reduced after assignments already existed — nothing is
// ever silently discarded).
// ---------------------------------------------------------------------------
let currentSchedule = {}; // { [date]: { [role]: [name|null, ...] } }

function slotCountFor(role, existingArray) {
  return Math.max(ROLE_SLOTS[role] || 1, existingArray?.length || 0);
}

// Fills in any missing dates/roles/slots with nulls so every date in the
// month has a consistent, fully-shaped entry to render and write against.
function normalizeSchedule(raw, sundays) {
  const normalized = {};
  const weekByDate = new Map(currentMonthWeeks.map((w) => [w.date, w]));
  for (const date of sundays) {
    const rawDate = raw?.[date] || {};
    normalized[date] = {};
    // Shape each date against its own roles, not the global three — a Vigil
    // needs seven lector slots, Good Friday needs no Collector key at all.
    const week = weekByDate.get(date) || {};
    for (const { name: role, slots } of rolesForWeek(week)) {
      const existing = Array.isArray(rawDate[role]) ? rawDate[role].slice() : [];
      const count = Math.max(slots, existing.length);
      while (existing.length < count) existing.push(null);
      normalized[date][role] = existing;
    }
    // Preserve assignments stored under a role the date no longer uses
    // (someone changed the template after assigning). Dropping them here
    // would delete real data on the next write.
    for (const [role, names] of Object.entries(rawDate)) {
      if (!(role in normalized[date]) && Array.isArray(names) && names.some(Boolean)) {
        normalized[date][role] = names.slice();
      }
    }
  }
  return normalized;
}

function getPreviousMonthKey(month) {
  const [year, m] = month.split("-").map(Number);
  const d = new Date(year, m - 2, 1); // m is 1-based; m-2 = previous month, 0-based
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

async function loadSchedule(month) {
  console.log(`[schedule] Loading schedule for ${month}`);
  const snap = await getDoc(doc(db, "schedules", month));
  const sundays = getMonthWeekDates(); // Sundays + any custom days added
  currentSchedule = normalizeSchedule(snap.exists() ? snap.data() : {}, sundays);
  console.log(`[schedule] Loaded schedule for ${sundays.length} date(s)`);
}

// Looks at the previous month's schedule doc (if any) to find who served
// each rotation-sensitive role on its last Sunday — so the "don't repeat
// back-to-back" rule also respects the boundary between months, not just
// within the currently-viewed one.
async function loadPreviousMonthLastAssignments(month) {
  const prevMonth = getPreviousMonthKey(month);
  console.log(`[schedule] Checking ${prevMonth} for rotation continuity`);
  const snap = await getDoc(doc(db, "schedules", prevMonth));
  if (!snap.exists()) {
    console.log(`[schedule] No schedule found for ${prevMonth}; rotation starts fresh`);
    return {};
  }
  const data = snap.data();
  const dates = Object.keys(data).sort();
  if (dates.length === 0) return {};
  const lastDate = dates[dates.length - 1];
  console.log(`[schedule] Using ${lastDate} (last Sunday of ${prevMonth}) for rotation continuity`);
  const lastDay = data[lastDate] || {};
  const result = {};
  // Whatever roles last month's final date actually used — it may have been
  // a custom liturgy with roles this month doesn't have.
  for (const role of Object.keys(lastDay)) {
    if (ROTATION_EXEMPT_ROLES.has(role)) continue;
    result[role] = new Set((lastDay[role] || []).filter(Boolean));
  }
  return result;
}

// Writes one role's full slot array for one date. Nested merge means only
// this date+role is touched — everything else in the month doc (other
// dates, other roles) is left exactly as it was.
async function writeScheduleSlot(month, date, role, updatedArray) {
  console.log(`[schedule] Writing ${role} slots for ${date}`);
  currentSchedule[date][role] = updatedArray;
  await setDoc(
    doc(db, "schedules", month),
    { [date]: { [role]: updatedArray } },
    { merge: true }
  );
  console.log(`[schedule] Saved ${role} slots for ${date}`);
}

// Builds, for every date+role, the pool of roster people who are linked,
// have that role, and answered yes/maybe for that date. "yes" candidates
// are listed before "maybe" ones so auto-assign prefers them.
function buildAvailabilityPools(items, sundays) {
  const rosterByName = new Map(rosterList.map((p) => [p.name, p]));
  const pools = {}; // { [date]: { [role]: [{name, status}, ...] } }
  const weekByDate = new Map(currentMonthWeeks.map((w) => [w.date, w]));
  for (const date of sundays) {
    pools[date] = {};
    for (const role of roleNamesForWeek(weekByDate.get(date) || {})) pools[date][role] = [];
  }
  for (const item of items) {
    if (!item.linkedRosterName) continue;
    const person = rosterByName.get(item.linkedRosterName);
    if (!person?.roles) continue;
    for (const resp of item.responses || []) {
      if (!pools[resp.date] || resp.status === "no") continue;
      for (const role of person.roles) {
        if (!(role in pools[resp.date])) continue;
        pools[resp.date][role].push({ name: item.linkedRosterName, status: resp.status });
      }
    }
  }
  for (const date of sundays) {
    for (const role of Object.keys(pools[date])) {
      pools[date][role].sort((a, b) => (a.status === b.status ? 0 : a.status === "yes" ? -1 : 1));
    }
  }
  return pools;
}

// The auto-assign algorithm. Only fills slots that are currently empty —
// it never overwrites an existing assignment (manual or from a previous
// auto-assign run), so re-running it after linking more submissions is
// always safe.
async function autoAssignSchedule(items, month) {
  const sundays = getMonthWeekDates(); // Sundays + any custom days added
  console.log(`[schedule] Auto-assign starting for ${sundays.length} date(s)`);

  const pools = buildAvailabilityPools(items, sundays);
  const prevAssignments = await loadPreviousMonthLastAssignments(month);
  const assignmentCounts = {}; // { [name]: count this month so far } — for fairness tie-breaking

  // Seed assignmentCounts and prevAssignments with whatever is already
  // filled in (manual edits or earlier auto-assign runs), so new picks
  // are fairly balanced against the full picture, not just what this run
  // adds.
  for (const date of sundays) {
    for (const role of Object.keys(currentSchedule[date])) {
      for (const name of currentSchedule[date][role]) {
        if (name) assignmentCounts[name] = (assignmentCounts[name] || 0) + 1;
      }
    }
  }

  let filledCount = 0;
  let gapCount = 0;
  let relaxedRotationCount = 0;

  for (const date of sundays) {
    const assignedToday = new Set();
    for (const role of Object.keys(currentSchedule[date])) {
      for (const name of currentSchedule[date][role]) {
        if (name) assignedToday.add(name);
      }
    }

    for (const role of Object.keys(currentSchedule[date])) {
      const slots = currentSchedule[date][role];
      const rotationExcluded = ROTATION_EXEMPT_ROLES.has(role) ? new Set() : prevAssignments[role] || new Set();

      for (let i = 0; i < slots.length; i++) {
        if (slots[i]) continue; // never overwrite an existing assignment

        const pool = pools[date][role] || [];
        const pickFrom = (excludeRotation) =>
          pool.filter(
            (c) =>
              !assignedToday.has(c.name) &&
              !slots.includes(c.name) &&
              (!excludeRotation || !rotationExcluded.has(c.name))
          );

        let candidates = pickFrom(true);
        let relaxed = false;
        if (candidates.length === 0 && rotationExcluded.size > 0) {
          candidates = pickFrom(false);
          relaxed = candidates.length > 0;
        }

        if (candidates.length === 0) {
          gapCount++;
          console.log(`[schedule] ${date} ${role} slot ${i + 1}: no eligible candidate, leaving as a gap`);
          continue;
        }

        candidates.sort((a, b) => {
          if (a.status !== b.status) return a.status === "yes" ? -1 : 1;
          const countDiff = (assignmentCounts[a.name] || 0) - (assignmentCounts[b.name] || 0);
          if (countDiff !== 0) return countDiff;
          return a.name.localeCompare(b.name);
        });

        const picked = candidates[0];
        slots[i] = picked.name;
        assignedToday.add(picked.name);
        assignmentCounts[picked.name] = (assignmentCounts[picked.name] || 0) + 1;
        filledCount++;
        if (relaxed) {
          relaxedRotationCount++;
          console.log(`[schedule] ${date} ${role} slot ${i + 1}: filled, relaxing rotation rule (no other candidate available)`);
        } else {
          console.log(`[schedule] ${date} ${role} slot ${i + 1}: filled`);
        }
      }
    }

    // What was assigned today (for rotation-sensitive roles) becomes the
    // exclusion set for next Sunday.
    for (const role of Object.keys(currentSchedule[date])) {
      if (ROTATION_EXEMPT_ROLES.has(role)) continue;
      prevAssignments[role] = new Set(currentSchedule[date][role].filter(Boolean));
    }
  }

  console.log(
    `[schedule] Auto-assign done: ${filledCount} slots filled ` +
      `(${relaxedRotationCount} with rotation relaxed), ${gapCount} still need coverage`
  );

  await setDoc(doc(db, "schedules", month), currentSchedule, { merge: true });
  console.log("[schedule] Auto-assign results saved");

  return { filledCount, gapCount, relaxedRotationCount };
}

function renderSchedule(items, month) {
  if (!scheduleHead || !scheduleBody) return;

  const sundays = getMonthWeekDates(); // Sundays + any custom days added
  console.log(`[render] Rendering schedule: ${sundays.length} date(s)`);
  const pools = buildAvailabilityPools(items, sundays);
  const rosterByRole = {};
  const roleWeekByDate = new Map(currentMonthWeeks.map((w) => [w.date, w]));
  for (const role of unionOfRoles(sundays.map((d) => roleWeekByDate.get(d) || {}))) {
    // Nobody's roster entry lists "Candle Bearer", so for a role outside the
    // standard set offer the whole roster rather than an empty dropdown.
    const qualified = rosterList.filter((p) => p.roles?.includes(role));
    rosterByRole[role] = (ROLE_LIST.includes(role) ? qualified : rosterList).map((p) => p.name);
  }
  // Each date's liturgical title, so the schedule reads the same way the
  // Availability month table and the public form do, instead of just a
  // bare "Aug 2".
  const titleByDate = new Map(currentMonthWeeks.map((w) => [w.date, w.title]));

  // Detect same-day double-bookings (a person in more than one role slot
  // on the same date) so they can be flagged, regardless of whether they
  // got there via auto-assign or a manual override.
  const conflictsByDate = {};
  for (const date of sundays) {
    const counts = {};
    for (const role of Object.keys(currentSchedule[date])) {
      for (const name of currentSchedule[date][role]) {
        if (name) counts[name] = (counts[name] || 0) + 1;
      }
    }
    conflictsByDate[date] = new Set(Object.keys(counts).filter((n) => counts[n] > 1));
  }

  scheduleHead.innerHTML = "";
  const roleTh = document.createElement("th");
  roleTh.className = "role-cell";
  roleTh.textContent = "Role";
  scheduleHead.appendChild(roleTh);
  const weekByDate = new Map(currentMonthWeeks.map((w) => [w.date, w]));

  for (const date of sundays) {
    const th = document.createElement("th");
    const dateSpan = document.createElement("span");
    dateSpan.className = "schedule-th-date";
    dateSpan.textContent = formatShortDate(date);
    th.appendChild(dateSpan);
    const title = titleByDate.get(date);
    if (title) {
      const titleSpan = document.createElement("span");
      titleSpan.className = "schedule-th-title";
      titleSpan.textContent = title;
      th.appendChild(titleSpan);
    }

    // Publish toggle — controls whether this date's role assignments show
    // up on the public schedule page (schedule.html). Saved as a
    // `published` flag on this week's own entry in months/{month}, same
    // pattern as the Pre-Cana flag in the Availability month table.
    const week = weekByDate.get(date);
    const publishBtn = document.createElement("button");
    publishBtn.type = "button";
    const isPublished = Boolean(week?.published);
    publishBtn.className = "schedule-publish-btn" + (isPublished ? " is-published" : "");
    publishBtn.textContent = isPublished ? "Published" : "Publish";
    publishBtn.title = isPublished
      ? "Visible on the public schedule page — click to unpublish"
      : "Not shown on the public schedule page yet — click to publish";
    publishBtn.addEventListener("click", async () => {
      await toggleWeekPublished(month, date);
      renderSchedule(currentItems, month);
    });
    th.appendChild(publishBtn);

    scheduleHead.appendChild(th);
  }

  scheduleBody.innerHTML = "";

  // A month containing Holy Week has more roles than an ordinary one, so the
  // rows are the union across its dates rather than the fixed three.
  const weekByDateForRoles = new Map(currentMonthWeeks.map((w) => [w.date, w]));
  const monthRoles = unionOfRoles(sundays.map((d) => weekByDateForRoles.get(d) || {}));

  monthRoles.forEach((role, roleIndex) => {
    const slotCount = Math.max(
      1,
      ...sundays.map((d) => slotsForRole(weekByDateForRoles.get(d) || {}, role)),
      ...sundays.map((d) => (currentSchedule[d]?.[role] || []).length)
    );

    for (let slotIndex = 0; slotIndex < slotCount; slotIndex++) {
      const tr = document.createElement("tr");
      // A light alternating tint per role (not per row) so every slot
      // belonging to the same role reads as one visual group, which
      // matters once a role has 2+ slots stacked on top of each other.
      if (roleIndex % 2 === 1) tr.classList.add("role-group-alt");
      const labelTd = document.createElement("td");
      labelTd.className = "role-cell";
      labelTd.textContent = slotCount > 1 ? `${role} ${slotIndex + 1}` : role;
      tr.appendChild(labelTd);

      for (const date of sundays) {
        const td = document.createElement("td");

        // This role may not exist on this date (no collection on Good
        // Friday). Show it as not-applicable rather than an empty dropdown
        // that would silently write a role the liturgy doesn't have.
        const appliesHere = slotsForRole(weekByDateForRoles.get(date) || {}, role) > 0;
        if (!appliesHere || slotIndex >= slotsForRole(weekByDateForRoles.get(date) || {}, role)) {
          td.className = "slot-na";
          td.textContent = "—";
          tr.appendChild(td);
          continue;
        }

        if (!currentSchedule[date][role]) currentSchedule[date][role] = [];
        const slots = currentSchedule[date][role];
        while (slots.length <= slotIndex) slots.push(null);
        const currentName = slots[slotIndex];

        const select = document.createElement("select");
        select.className = "schedule-select";

        const blank = document.createElement("option");
        blank.value = "";
        blank.textContent = "— needs coverage —";
        select.appendChild(blank);

        const availableNames = new Set((pools[date][role] || []).map((c) => c.name));
        const availableGroup = document.createElement("optgroup");
        availableGroup.label = "Available";
        const otherGroup = document.createElement("optgroup");
        otherGroup.label = "Other roster members";

        for (const name of rosterByRole[role]) {
          const opt = document.createElement("option");
          opt.value = name;
          opt.textContent = availableNames.has(name)
            ? name + ((pools[date][role].find((c) => c.name === name)?.status) === "maybe" ? " (maybe)" : "")
            : name;
          if (name === currentName) opt.selected = true;
          (availableNames.has(name) ? availableGroup : otherGroup).appendChild(opt);
        }
        if (availableGroup.children.length) select.appendChild(availableGroup);
        if (otherGroup.children.length) select.appendChild(otherGroup);

        const isConflict = currentName && conflictsByDate[date].has(currentName);
        select.classList.toggle("slot-gap", !currentName);
        select.classList.toggle("slot-conflict", !!isConflict);

        select.addEventListener("change", async () => {
          console.log(`[schedule] Slot changed: ${date} / ${role} / slot ${slotIndex + 1}`);
          const newName = select.value || null;
          const updated = currentSchedule[date][role].slice();
          updated[slotIndex] = newName;
          select.disabled = true;
          try {
            await writeScheduleSlot(month, date, role, updated);
            renderSchedule(currentItems, month);
          } catch (err) {
            console.error(`[schedule] Failed to save slot change:`, err.message);
            dashboardError.textContent = "Failed to save schedule change: " + err.message;
            dashboardError.hidden = false;
          } finally {
            select.disabled = false;
          }
        });

        td.appendChild(select);
        if (isConflict) {
          const warn = document.createElement("span");
          warn.className = "slot-warning";
          warn.textContent = "Double-booked today";
          td.appendChild(warn);
        }
        tr.appendChild(td);
      }
      scheduleBody.appendChild(tr);
    }
  });
}

// Renders every view that depends on the current data set — keeps the
// table, the weekly summary, the schedule, and the header line all in sync.
function renderAll(items, month) {
  renderMonthWeeks(month);
  renderTable(items, month);
  renderWeeklySummary(items, month);
  renderSchedule(items, month);
  renderSummary(items);
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------
let currentItems = [];

async function refreshDashboard() {
  const month = monthInput.value;
  console.log(`[dashboard] Refresh started for month ${month || "(none selected)"}`);
  dashboardError.hidden = true;
  summaryLine.textContent = "Loading…";
  responsesBody.innerHTML = "";
  if (!month) {
    console.warn("[dashboard] Refresh aborted: no month selected");
    return;
  }

  try {
    console.log("[dashboard] Loading roster, device links, and month in parallel");
    // loadSchedule reads getMonthWeekDates(), which reads off currentMonthWeeks
    // — so loadMonthWeeks has to finish first; it can't run in the same
    // Promise.all as loadSchedule the way the others can.
    await Promise.all([
      loadRoleTemplates(),
      loadRoster(),
      loadDeviceLinks(),
      loadActiveMonth(),
      loadMonthWeeks(month),
    ]);
    await loadSchedule(month);
    currentItems = await loadResponsesForMonth(month);
    await runAutoLink(currentItems);
    renderAll(currentItems, month);
    console.log(`[dashboard] Refresh complete: ${currentItems.length} items loaded`);
  } catch (err) {
    console.error("[dashboard] Refresh failed:", err.message);
    dashboardError.textContent =
      "Failed to load data: " + err.message + adminErrorHint(err, auth.currentUser?.email);
    dashboardError.hidden = false;
    summaryLine.textContent = "";
  }
}

refreshBtn.addEventListener("click", () => {
  console.log("[dashboard] Refresh button clicked");
  refreshDashboard();
});
monthInput.addEventListener("change", () => {
  console.log(`[dashboard] Month picker changed to ${monthInput.value}`);
  refreshDashboard();
});

autoLinkBtn.addEventListener("click", async () => {
  console.log("[auto-link] Manual auto-link run triggered");
  autoLinkBtn.disabled = true;
  autoLinkBtn.textContent = "Running…";
  try {
    await loadDeviceLinks();
    const count = await runAutoLink(currentItems);
    renderAll(currentItems, monthInput.value);
    summaryLine.textContent += ` (${count} newly auto-linked)`;
    console.log(`[auto-link] Manual run complete: ${count} newly auto-linked`);
  } catch (err) {
    console.error("[auto-link] Manual run failed:", err.message);
    dashboardError.textContent = "Auto-link failed: " + err.message;
    dashboardError.hidden = false;
  } finally {
    autoLinkBtn.disabled = false;
    autoLinkBtn.textContent = "Run auto-link";
  }
});

function setScheduleStatus(message, kind) {
  if (!scheduleStatus) return;
  scheduleStatus.hidden = false;
  scheduleStatus.textContent = message;
  scheduleStatus.classList.remove("roster-status-success", "roster-status-error");
  if (kind === "success") scheduleStatus.classList.add("roster-status-success");
  if (kind === "error") scheduleStatus.classList.add("roster-status-error");
}

autoAssignBtn?.addEventListener("click", async () => {
  console.log("[schedule] Auto-assign button clicked");
  const month = monthInput.value;
  if (!month) return;
  autoAssignBtn.disabled = true;
  autoAssignBtn.textContent = "Assigning…";
  setScheduleStatus("Auto-assigning open slots…", "info");
  try {
    const { filledCount, gapCount, relaxedRotationCount } = await autoAssignSchedule(currentItems, month);
    renderSchedule(currentItems, month);
    let message = `✓ Filled ${filledCount} slot${filledCount === 1 ? "" : "s"}.`;
    if (relaxedRotationCount) {
      message += ` ${relaxedRotationCount} needed the back-to-back rule relaxed (no other candidate available).`;
    }
    if (gapCount) {
      message += ` ${gapCount} slot${gapCount === 1 ? "" : "s"} still need${gapCount === 1 ? "s" : ""} coverage — nobody available/linked yet.`;
    }
    setScheduleStatus(message, gapCount ? "error" : "success");
    console.log(`[schedule] Auto-assign complete: ${filledCount} filled, ${gapCount} gaps, ${relaxedRotationCount} relaxed`);
  } catch (err) {
    console.error("[schedule] Auto-assign failed:", err.message);
    setScheduleStatus("Auto-assign failed: " + err.message, "error");
  } finally {
    autoAssignBtn.disabled = false;
    autoAssignBtn.textContent = "Auto-assign";
  }
});

// Note: this button does NOT make the month live to the parish — it only
// (re)generates the selected month's Sundays and computed liturgical titles
// and saves them to Firestore. "Open to the parish" (below) is the separate
// action that actually flips config/site.activeMonth.
createWeeksBtn?.addEventListener("click", async () => {
  const month = monthInput.value;
  if (!month) return;
  console.log(`[months] Reset-schedule clicked for ${month}`);

  // Regenerating would blow away any title you'd corrected by hand, so the
  // existing set has to be confirmed away explicitly.
  if (currentMonthWeeks.length) {
    if (
      !confirm(
        `${monthLabel(month)} already has ${currentMonthWeeks.length} weeks set up. ` +
          `Reset them to the computed defaults from the Church calendar? Any titles you edited by hand will be replaced. ` +
          `(Pre-Cana flags, published status, and any custom days you've added are kept.)`
      )
    ) {
      console.log("[months] Reset-schedule cancelled by admin");
      return;
    }
  }

  createWeeksBtn.disabled = true;
  createWeeksBtn.textContent = "Resetting…";
  try {
    // Titles get regenerated fresh from the Church calendar (that's the
    // point of this button), but Pre-Cana is an admin note unrelated to the
    // calendar — carry forward whatever was already saved for a date rather
    // than silently clearing it. Custom days (added via "Add a day" below)
    // aren't part of the calendar calculation at all, so they'd otherwise
    // vanish on every reset — keep any whose date doesn't collide with a
    // freshly computed Sunday.
    const preCanaByDate = new Map(currentMonthWeeks.map((w) => [w.date, w.preCana]));
    const publishedByDate = new Map(currentMonthWeeks.map((w) => [w.date, w.published]));
    const computed = buildWeeksForMonth(month).map((w) => ({
      ...w,
      preCana: preCanaByDate.get(w.date) || false,
      published: publishedByDate.get(w.date) || false,
    }));
    const computedDates = new Set(computed.map((w) => w.date));
    const preservedCustomDays = currentMonthWeeks.filter(
      (w) => w.custom && !computedDates.has(w.date)
    );
    const weeks = [...computed, ...preservedCustomDays].sort((a, b) =>
      a.date.localeCompare(b.date)
    );
    console.log(
      `[months] Generated ${computed.length} computed week(s), kept ${preservedCustomDays.length} custom day(s)`
    );
    await writeMonthWeeks(month, weeks);
    renderMonthWeeks(month);
    setMonthStatus(
      `✓ Reset ${weeks.length} week${weeks.length === 1 ? "" : "s"} for ${monthLabel(
        month
      )} to the computed defaults. Check each title against its USCCB link, then open the month to the parish.`,
      "success"
    );
  } catch (err) {
    console.error("[months] Reset-schedule failed:", err.message);
    setMonthStatus("Couldn't reset the schedule: " + err.message, "error");
  } finally {
    createWeeksBtn.disabled = false;
    createWeeksBtn.textContent = "Reset schedule";
  }
});

// Seeds the roleTemplates collection from role-templates.json, which ships
// with the site. Re-running overwrites a template of the same id, so editing
// the file and re-importing is how you change one — dates that already have a
// snapshot applied are untouched by design.
importTemplatesBtn?.addEventListener("click", async () => {
  importTemplatesBtn.disabled = true;
  const original = importTemplatesBtn.textContent;
  importTemplatesBtn.textContent = "Importing…";
  try {
    const res = await fetch("role-templates.json");
    if (!res.ok) throw new Error(`couldn't read role-templates.json (${res.status})`);
    const { templates } = await res.json();

    let count = 0;
    for (const [id, tpl] of Object.entries(templates || {})) {
      if (!tpl?.name || !Array.isArray(tpl.roles) || !tpl.roles.length) {
        console.warn(`[roles] Skipping malformed template "${id}"`);
        continue;
      }
      await setDoc(doc(db, "roleTemplates", id), {
        name: tpl.name,
        roles: tpl.roles.map((r) => ({ name: String(r.name), slots: Number(r.slots) || 1 })),
      });
      count++;
    }

    await loadRoleTemplates();
    renderMonthWeeks(monthInput.value);
    setMonthStatus(
      `✓ Imported ${count} role template${count === 1 ? "" : "s"}. Pick one in the Roles column for a Triduum date.`,
      "success"
    );
  } catch (err) {
    console.error("[roles] Template import failed:", err.message);
    setMonthStatus("Couldn't import role templates: " + err.message, "error");
  } finally {
    importTemplatesBtn.disabled = false;
    importTemplatesBtn.textContent = original;
  }
});

// ---------------------------------------------------------------------------
// Role template editor
//
// Templates are built and edited here rather than by hand-editing JSON. The
// starter file is still importable as a shortcut, but it's a convenience, not
// the way in.
//
// Editing a template deliberately does NOT touch dates it has already been
// applied to: those hold a snapshot (see applyRoleTemplate), so a liturgy
// that has already happened is never rewritten underneath you.
// ---------------------------------------------------------------------------
let editingTemplateId = null;  // null = nothing open, "" = a new one

function setTemplateStatus(message, kind) {
  if (!templateStatus) return;
  templateStatus.hidden = false;
  templateStatus.textContent = message;
  templateStatus.classList.remove("roster-status-success", "roster-status-error");
  if (kind === "success") templateStatus.classList.add("roster-status-success");
  if (kind === "error") templateStatus.classList.add("roster-status-error");
}

// Doc ids are slugs so they read sensibly in the Firebase console. Generated
// once on create and then left alone — renaming a template must not orphan
// the old document and strand the dates pointing at it.
function slugify(name) {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function renderTemplateSelect(selectedId = "") {
  if (!templateSelect) return;
  templateSelect.innerHTML = "";

  const blank = document.createElement("option");
  blank.value = "__none__";
  blank.textContent = "— choose a template to edit —";
  templateSelect.appendChild(blank);

  const create = document.createElement("option");
  create.value = "";
  create.textContent = "+ New template";
  templateSelect.appendChild(create);

  for (const t of roleTemplates) {
    const opt = document.createElement("option");
    opt.value = t.id;
    opt.textContent = t.name || t.id;
    templateSelect.appendChild(opt);
  }
  templateSelect.value = selectedId || "__none__";

  if (roleTemplatesMeta) {
    const n = roleTemplates.length;
    roleTemplatesMeta.textContent = n ? `${n} template${n === 1 ? "" : "s"}` : "none yet";
  }
}

// One editable row per role: name, how many are needed, and a remove button.
function addTemplateRoleRow(role = { name: "", slots: 1 }) {
  const row = document.createElement("div");
  row.className = "template-role-row";

  const nameInputEl = document.createElement("input");
  nameInputEl.type = "text";
  nameInputEl.className = "template-role-name";
  nameInputEl.placeholder = "e.g. Candle Bearer";
  nameInputEl.value = role.name || "";

  const slotsInput = document.createElement("input");
  slotsInput.type = "number";
  slotsInput.className = "template-role-slots";
  slotsInput.min = "1";
  slotsInput.max = "20";
  slotsInput.value = String(role.slots || 1);
  slotsInput.setAttribute("aria-label", "How many people");

  const times = document.createElement("span");
  times.className = "template-role-times";
  times.textContent = "×";

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "template-role-remove";
  remove.textContent = "Remove";
  remove.addEventListener("click", () => row.remove());

  row.appendChild(nameInputEl);
  row.appendChild(times);
  row.appendChild(slotsInput);
  row.appendChild(remove);
  templateRoles.appendChild(row);
  return nameInputEl;
}

function openTemplate(id) {
  editingTemplateId = id;
  templateRoles.innerHTML = "";

  if (id === "") {
    // New: start from the standard three so the common case is a tweak
    // rather than typing everything from nothing.
    templateName.value = "";
    for (const r of defaultRoles()) addTemplateRoleRow(r);
  } else {
    const tpl = roleTemplates.find((t) => t.id === id);
    if (!tpl) return;
    templateName.value = tpl.name || "";
    for (const r of tpl.roles || []) addTemplateRoleRow(r);
    if (!(tpl.roles || []).length) addTemplateRoleRow();
  }

  templateEditor.hidden = false;
  deleteTemplateBtn.hidden = id === "";
  templateStatus.hidden = true;
}

function readTemplateRoles() {
  const out = [];
  const seen = new Set();
  for (const row of templateRoles.querySelectorAll(".template-role-row")) {
    const name = row.querySelector(".template-role-name").value.trim();
    if (!name) continue;                 // blank rows are just ignored
    if (seen.has(name)) continue;        // a duplicate would double-count
    seen.add(name);
    const raw = parseInt(row.querySelector(".template-role-slots").value, 10);
    out.push({ name, slots: Number.isInteger(raw) && raw > 0 ? Math.min(raw, 20) : 1 });
  }
  return out;
}

templateSelect?.addEventListener("change", () => {
  const value = templateSelect.value;
  if (value === "__none__") {
    templateEditor.hidden = true;
    editingTemplateId = null;
    return;
  }
  openTemplate(value);
});

addTemplateRoleBtn?.addEventListener("click", () => {
  const input = addTemplateRoleRow();
  input.focus();
});

saveTemplateBtn?.addEventListener("click", async () => {
  const name = templateName.value.trim();
  if (!name) {
    setTemplateStatus("Give the template a name first.", "error");
    return;
  }
  const roles = readTemplateRoles();
  if (!roles.length) {
    setTemplateStatus("Add at least one role.", "error");
    return;
  }

  // Keep the id stable across renames; only generate one on create.
  let id = editingTemplateId;
  if (!id) {
    id = slugify(name) || `template-${Date.now()}`;
    if (roleTemplates.some((t) => t.id === id)) {
      setTemplateStatus(`There's already a template called “${name}”. Pick a different name.`, "error");
      return;
    }
  }

  saveTemplateBtn.disabled = true;
  saveTemplateBtn.textContent = "Saving…";
  try {
    await setDoc(doc(db, "roleTemplates", id), { name, roles });
    await loadRoleTemplates();
    renderTemplateSelect(id);
    editingTemplateId = id;
    deleteTemplateBtn.hidden = false;
    // The Roles column's picker lists templates, so it has to be rebuilt.
    renderMonthWeeks(monthInput.value);
    setTemplateStatus(
      `✓ Saved “${name}” with ${roles.length} role${roles.length === 1 ? "" : "s"}.`,
      "success"
    );
  } catch (err) {
    console.error("[roles] Failed to save template:", err.message);
    setTemplateStatus("Couldn't save that template: " + err.message, "error");
  } finally {
    saveTemplateBtn.disabled = false;
    saveTemplateBtn.textContent = "Save template";
  }
});

deleteTemplateBtn?.addEventListener("click", async () => {
  if (!editingTemplateId) return;
  const tpl = roleTemplates.find((t) => t.id === editingTemplateId);
  const label = tpl?.name || editingTemplateId;

  if (
    !confirm(
      `Delete the “${label}” template?\n\n` +
        `Dates you've already applied it to keep their roles — they hold their own copy. ` +
        `You just won't be able to apply this one to anything new.`
    )
  ) {
    return;
  }

  deleteTemplateBtn.disabled = true;
  try {
    await deleteDoc(doc(db, "roleTemplates", editingTemplateId));
    await loadRoleTemplates();
    editingTemplateId = null;
    templateEditor.hidden = true;
    renderTemplateSelect();
    renderMonthWeeks(monthInput.value);
    setTemplateStatus(`✓ Deleted “${label}”.`, "success");
  } catch (err) {
    console.error("[roles] Failed to delete template:", err.message);
    setTemplateStatus("Couldn't delete that template: " + err.message, "error");
  } finally {
    deleteTemplateBtn.disabled = false;
  }
});

function setAddDayStatus(message, kind) {
  if (!addDayStatus) return;
  addDayStatus.hidden = false;
  addDayStatus.textContent = message;
  addDayStatus.classList.remove("roster-status-success", "roster-status-error");
  if (kind === "success") addDayStatus.classList.add("roster-status-success");
  if (kind === "error") addDayStatus.classList.add("roster-status-error");
}

// Adds a one-off day to the currently selected month — Christmas Eve, Holy
// Thursday, an Easter Vigil, or anything else that isn't a plain Sunday but
// still needs its own availability/schedule. Unlike the regular Sundays,
// there's no calendar formula for what these should be called, so the title
// is just whatever the admin types.
addDayBtn?.addEventListener("click", async () => {
  const month = monthInput.value;
  if (!month) {
    setAddDayStatus("Pick a month first.", "error");
    return;
  }
  const dateStr = addDayDate?.value;
  if (!dateStr) {
    setAddDayStatus("Pick a date first.", "error");
    return;
  }

  const [y, m, d] = dateStr.split("-").map(Number);
  const monthOfDate = `${y}-${pad2(m)}`;
  if (monthOfDate !== month) {
    setAddDayStatus(
      `${dateStr} isn't in ${monthLabel(month)} — switch the Month picker above to ${monthLabel(
        monthOfDate
      )} first, then add it there.`,
      "error"
    );
    return;
  }
  if (currentMonthWeeks.some((w) => w.date === dateStr)) {
    setAddDayStatus(`${monthLabel(month)} already has an entry for ${dateStr}.`, "error");
    return;
  }

  const dateObj = new Date(y, m - 1, d);
  const label = dateObj.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  const newDay = {
    date: dateStr,
    label,
    title: (addDayTitle?.value || "").trim(),
    usccbUrl: usccbUrl(dateObj),
    preCana: false,
    published: false,
    custom: true,
  };

  console.log(`[months] Adding custom day ${dateStr}`);
  addDayBtn.disabled = true;
  try {
    const updated = [...currentMonthWeeks, newDay].sort((a, b) => a.date.localeCompare(b.date));
    await writeMonthWeeks(month, updated);
    renderMonthWeeks(month);
    setAddDayStatus(`✓ Added ${label}.`, "success");
    if (addDayDate) addDayDate.value = "";
    if (addDayTitle) addDayTitle.value = "";
  } catch (err) {
    console.error(`[months] Failed to add ${dateStr}:`, err.message);
    setAddDayStatus("Couldn't add that day: " + err.message, "error");
  } finally {
    addDayBtn.disabled = false;
  }
});

setActiveBtn?.addEventListener("click", async () => {
  const month = monthInput.value;
  if (!month) return;
  console.log(`[months] Set-active clicked for ${month}`);

  if (!currentMonthWeeks.length) {
    setMonthStatus("Create this month's weeks before opening it to the parish.", "error");
    return;
  }
  if (
    !confirm(
      `Make ${monthLabel(month)} the month the public form asks about?` +
        (activeMonth ? ` This replaces ${monthLabel(activeMonth)}.` : "")
    )
  ) {
    console.log("[months] Set-active cancelled by admin");
    return;
  }

  setActiveBtn.disabled = true;
  setActiveBtn.textContent = "Opening…";
  try {
    await setDoc(
      doc(db, "config", "site"),
      { activeMonth: month, updatedAt: serverTimestamp() },
      { merge: true }
    );
    activeMonth = month;
    renderMonthWeeks(month);
    setMonthStatus(
      `✓ ${monthLabel(month)} is now live — the public form is asking about its ${
        currentMonthWeeks.length
      } Sundays.`,
      "success"
    );
    console.log(`[months] Active month set to ${month}`);
  } catch (err) {
    console.error("[months] Set-active failed:", err.message);
    setMonthStatus("Couldn't open that month: " + err.message, "error");
    setActiveBtn.disabled = false;
    setActiveBtn.textContent = "Open to the parish";
  }
});

clearScheduleBtn?.addEventListener("click", async () => {
  console.log("[schedule] Clear schedule requested");
  const month = monthInput.value;
  if (!month) return;
  if (!confirm(`Clear the entire schedule for ${month}? This removes every assignment (auto and manual) and can't be undone.`)) {
    console.log("[schedule] Clear schedule cancelled by admin");
    return;
  }
  clearScheduleBtn.disabled = true;
  try {
    console.log(`[schedule] Deleting schedule document for ${month}`);
    await deleteDoc(doc(db, "schedules", month));
    await loadSchedule(month);
    renderSchedule(currentItems, month);
    setScheduleStatus("Schedule cleared.", "success");
    console.log("[schedule] Schedule cleared");
  } catch (err) {
    console.error("[schedule] Clear failed:", err.message);
    setScheduleStatus("Failed to clear schedule: " + err.message, "error");
  } finally {
    clearScheduleBtn.disabled = false;
  }
});
