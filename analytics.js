// ---------------------------------------------------------------------------
// analytics.js — thin wrapper around gtag.
//
// Two reasons this exists rather than calling gtag() directly:
//
//   * gtag isn't always there. It's loaded by an inline script in the two
//     public pages' <head>, but not on admin.html (deliberately untracked),
//     and an ad blocker or a privacy-focused browser will stop it loading
//     anywhere. A missing gtag must never break a form submission, so every
//     call is guarded.
//   * It gives one place to enforce the rule below.
//
// NEVER pass personal data here. Not the name someone typed, not their notes,
// not an email. GA is a third party and this is a parish site — event
// parameters should be counts, months, and fixed category strings only.
// Anything identifying belongs in Firestore, which is access-controlled, and
// nowhere else.
// ---------------------------------------------------------------------------

export function track(eventName, params = {}) {
  try {
    if (typeof window.gtag !== "function") {
      console.log(`[analytics] gtag unavailable, skipping "${eventName}"`);
      return;
    }
    window.gtag("event", eventName, params);
    console.log(`[analytics] ${eventName}`, params);
  } catch (err) {
    // Analytics failing is never worth interrupting the user for.
    console.warn(`[analytics] Couldn't send "${eventName}":`, err.message);
  }
}
