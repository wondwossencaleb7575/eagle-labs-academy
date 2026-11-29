# Testing

The tests run the real application against a real PostgreSQL database that they wipe and rebuild from the
migrations at the start of every test file. **Never point them at a database you want to keep.**

## Setup (once)

A local PostgreSQL 15+ with a scratch database and the three Supabase API roles (so the security migration runs
exactly as it does on Supabase):

```bash
createdb academy_test
psql -c "create role anon nologin" -c "create role authenticated nologin" -c "create role service_role nologin"
```

The defaults expect PostgreSQL on a Unix socket in `/tmp`. Otherwise set:

```bash
export TEST_ADMIN_DATABASE_URL=postgresql://postgres:<pw>@localhost:5432/academy_test   # runs migrations
export TEST_DATABASE_URL=postgresql://academy_app:test-app-password@localhost:5432/academy_test  # the app
```

## Run

```bash
npm test          # workflow, security, learning and i18n tests (about a minute)
npm run test:ui   # browser tests; needs Playwright: npm i -D playwright && npx playwright install chromium
```

Emails are captured in memory during tests (nothing is sent).

## What is covered

| File | Covers |
|---|---|
| `tests/auth.test.js` | registration (validation, duplicate email, role injection ignored), sign-in and sign-out, cookie flags, same-answer for unknown accounts, open-redirect protection, CSRF (missing token, wrong token, cross-site origin), email verification (single use), password reset (single use, revokes sessions), forgot-password does not reveal accounts, sign-in rate limit, password change, suspension |
| `tests/authorization.test.js` | every protected page for visitors, students, instructors and admins; admin actions refused on the server for students and instructors; role grant/revoke with audit; own-admin and last-admin protection; students cannot see or change other students' applications; security headers; health and cron endpoints |
| `tests/courses.test.js` | seeded programs and prices in both languages; create (draft hidden), publish, edit, unpublish, archive with audit; validation and duplicate URL names; HTML escaping; catalog search and filters; categories; cohorts with schedules and instructors; instructor profile publication; legal pages and FAQs; contact form and honeypot |
| `tests/enrollment.test.js` | sign-in redirect to the application form; email verification required; full workflow (apply, duplicate refused, request info, reply, approve, cohort full, reject, withdraw, re-apply, history, audit); database-level duplicate and consistency constraints; concurrent approvals cannot overfill; closed, past-deadline and unpublished intakes; price plan from another course refused; dashboard figures; capacity cannot drop below seats taken |
| `tests/i18n.test.js` | English and Amharic have identical keys and placeholders; every key used in code exists; no inline styles or scripts in templates |
| `tests/learning.test.js` | activation with payment record and email; course access (active only, outsiders, other instructors, preview mode); content builder drafts, reordering, safe formatting and embeds; explicit, idempotent completion; uploads checked by content, private downloads, draft and staff-only files hidden, HTML served as text; assignments with versions, files, review, revision, grade bounds, history, audit and notifications; late work; announcements scoped to cohorts; notification read states; deadline reminders sent once; CSRF on uploads |
| `tests/exercises.test.js` | every auto-graded question type, forged scores ignored, answer key hidden until allowed, attempt limit (also under concurrent submits), completion gate; manual review with point limits; code questions: hidden tests never sent, browser results not trusted, verification through a fake Judge0 server (which never executes code), runner outage falls back to review; worker CSP; class sessions generated from the schedule, reschedule/cancel notifications, attendance window, corrections with history, cross-cohort marks refused |
| `tests/pages.test.js` | every learning, teaching and admin page renders for each role in English and Amharic, with no untranslated keys |
| `tests/ui/learning.test.js` | learning and teaching pages in Chromium at phone and desktop widths (no sideways scrolling, no console/CSP errors); the Python playground really runs code, reads input, stops an infinite loop, restarts, and cannot use fetch, XHR, WebSocket, Worker or Pyodide's `open_url` |
| `tests/ui/responsive.test.js` | 40+ pages (public, student, instructor, admin, both languages) at 375 px, 820 px and 1440 px: no sideways scrolling, no console or CSP errors, one `<h1>`, alt text on every image; mobile menu by keyboard and Escape; FAQ by keyboard; confirmation dialog |

CI (`.github/workflows/ci.yml`) runs `npm test` on every push and pull request.
