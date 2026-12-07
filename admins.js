// ---------------------------------------------------------------------------
// admins.js — who may use the admin pages.
//
// ⚠️ THIS LIST EXISTS TWICE, AND BOTH COPIES MUST MATCH.
//
//   1. Here. Read by admin.html, email.html and stats.html. This copy is a
//      convenience only: it decides whether a page shows you its contents.
//   2. `isAdmin()` in firestore.rules. THAT is the real enforcement — it's
//      what actually permits or refuses every read and write. firestore.rules
//      is gitignored and pasted into the Firebase console by hand, so it
//      cannot import this file.
//
// To add someone, edit BOTH, then re-paste the rules in the Firebase console
// (Firestore Database → Rules → Publish). Editing only this file gives them a
// page that loads and then fails every query; editing only the rules leaves
// them staring at a sign-in screen that rejects them. Neither failure names
// its own cause, which is why adminErrorHint() below exists.
//
// This used to be copy-pasted into all three admin pages separately, so
// adding one person meant four edits instead of two.
// ---------------------------------------------------------------------------

export const ALLOWED_ADMIN_EMAILS = ["acatao2210@gmail.com"];

/**
 * Whether a signed-in account may use the admin pages.
 * Case-insensitive: Google may hand back an address with different casing
 * from the one typed into the list.
 */
export function isAllowedAdmin(email) {
  if (!email) return false;
  const needle = email.trim().toLowerCase();
  return ALLOWED_ADMIN_EMAILS.some((e) => e.trim().toLowerCase() === needle);
}

/**
 * Extra explanation to append to a Firestore error message.
 *
 * The dangerous drift is being on the list above but NOT in firestore.rules:
 * the page lets you in, then every query fails with "permission-denied", which
 * reads like a bug rather than a stale rules paste. Since the two copies
 * can't be checked against each other automatically, this at least makes the
 * symptom name its own cause.
 *
 * Returns "" for unrelated errors so callers can append it unconditionally.
 */
export function adminErrorHint(err, signedInEmail) {
  const code = err?.code || "";
  const message = err?.message || "";
  const denied =
    code === "permission-denied" ||
    code === "firestore/permission-denied" ||
    // Underscore included deliberately: the SDK surfaces this as
    // "permission-denied" in `code` but "PERMISSION_DENIED" in some raw
    // backend messages, and matching only one form misses the other.
    /permission[-_ ]denied|insufficient permissions/i.test(message);

  if (!denied) return "";

  // Being on the client list makes a stale rules paste by far the likeliest
  // cause; not being on it means this page shouldn't have let them in at all.
  return isAllowedAdmin(signedInEmail)
    ? ` — ${signedInEmail} is on this site's admin list but Firestore refused the request, which usually means firestore.rules is out of date in the Firebase console. Re-paste it (Firestore Database → Rules → Publish) and make sure isAdmin() includes this address.`
    : ` — ${signedInEmail || "this account"} isn't authorized for admin access.`;
}
