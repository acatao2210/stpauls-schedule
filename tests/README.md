# Tests

```sh
node --test tests/*.test.js
```

No install step, no dependencies, no `package.json`. These use Node's built-in
test runner (`node:test`, Node 18+), which keeps the project what it has always
been: static files you can open in a browser.

## What's covered

| File | Module | Why it's worth testing |
|---|---|---|
| `liturgical.test.js` | `liturgical.js` | The Church calendar, computed from Easter. A wrong title goes out on an email and into a bulletin. Includes regression guards for two real defects, and a 2024–2045 consistency sweep. |
| `names.test.js` | `names.js` | How people are addressed publicly. The property that matters — two different people never sharing a display name — is asserted directly. |
| `stats-metrics.test.js` | `stats-metrics.js` | The fairness maths. A silent error here reads as a real-world injustice rather than a bug. |
| `dates.test.js` | `dates.js` | Date codes and labels. The two six-digit codes (MMDDYY vs YYMMDD) are easy to confuse, so a test pins them apart. |
| `admins.test.js` | `admins.js` | Who gets in, and the detector for a stale `firestore.rules` paste. |
| `roles.test.js` | `roles.js` | Guard rail for config that used to be duplicated across four files. |

## What isn't covered, and why

Anything that touches the DOM or Firestore — `admin.js`, `app.js`, `schedule.js`,
`checklist.js`, `email.js`, `stats.js`. Those modules import the Firebase SDK
from a CDN URL, which Node can't resolve, and they're mostly wiring: read a
document, build some elements, attach a listener.

The pure logic was deliberately pulled out of them into `liturgical.js`,
`names.js`, `dates.js`, `stats-metrics.js`, `roles.js` and `admins.js` precisely
so it could be tested without a browser. **When adding logic worth trusting, put
it in one of those modules rather than inline in a page script.**

Covering the page scripts properly would need a DOM emulator and a Firestore
mock — worth it if this grows, hard to justify today.

## Conventions

- Tests assert against **independently known values**, never against the output
  of the function under test. Easter dates are the textbook ones; 2027's are
  additionally corroborated by bible.usccb.org.
- Where a bug has been fixed, there's a named regression test saying so, with
  the original symptom in the comment.
- Degenerate input (empty, null, missing fields) is tested explicitly: most of
  this code runs on data a volunteer typed.
