# Architecture

## Starting point

Before this project the Eagle Labs GitHub account held three static single-page sites (`Eagle-Labs`, `Eagle-Lab`,
`Eagle-Labs-Portfolio`) with no backend, database or accounts, and one real application, the **Exam Portal**
(Node, Express, Supabase PostgreSQL, scrypt passwords, cookie sessions, CSRF checks, rate limits, audit log,
`node:test`). The academy follows the Exam Portal's proven stack and security patterns rather than introducing a
new framework. Brand assets (the circuit-eagle emblem and the network-eagle image) and real public facts (contact
email, social accounts, location) were taken from the existing sites.

## Request flow

```
browser ──HTTPS──> Vercel ──> static file in public/ (CSS, JS, fonts, images; cached)
                         └──> api/index.js (Express) ──> services ──> PostgreSQL (Supabase, schema "academy")
```

* Every page is rendered on the server (EJS). Pages work without JavaScript; `public/js/app.js` only adds the
  mobile menu, confirmation dialogs, password visibility, loading states and filter auto-submit.
* URLs carry the language: `/en/...` and `/am/...`. `/` redirects using the `lang` cookie or `Accept-Language`.
* Forms post back to the same server; results come back as a redirect with a one-time flash message.

## Code organisation

| Layer | Responsibility |
|---|---|
| `src/routes/*` | HTTP only: read and validate input (`lib/validate.js`), call a service, render or redirect |
| `src/services/*` | Business rules and all SQL. Multi-step changes run in `db.tx()` transactions |
| `src/middleware/*` | Security headers, CSRF, authentication, role checks, flash messages |
| `views/` | Presentation only. Output is escaped by default (`<%= %>`); raw output (`<%- %>`) is used only for trusted partials and icons |

## Data model (schema `academy`)

```
users ─┬─ user_roles (student | instructor | admin; a user may hold several)
       ├─ sessions, auth_tokens (hashed)            rate_limits (abuse protection)
       ├─ student_profiles, instructor_profiles
       └─ enrollments ── enrollment_events (full status history)
course_categories ── courses ─┬─ course_translations (en, am)
                              ├─ course_modules ── lessons ── lesson_progress, lesson_views   (draft | published)
                              ├─ course_price_plans (monthly | full_course)
                              ├─ course_instructors
                              ├─ faqs (course-specific; course_id null = general FAQ)
                              └─ cohorts ─┬─ cohort_schedule_slots (weekday + times)
                                          ├─ cohort_instructors
                                          └─ enrollments
                              ├─ assignments ── assignment_deadlines (per cohort)
                              │      └─ submissions ── submission_versions, submission_files, grades, grade_history
                              ├─ exercises ── exercise_questions ── exercise_attempts
                              └─ materials (files, links, videos, recordings; on course/module/lesson/assignment/session)
cohorts ── class_sessions ── attendance ── attendance_history
announcements (global | course | cohort) · notifications · deadline_reminders
payments (manual records on activation; online in Phase 3) · certificates (Phase 3)
pages (privacy, terms; en/am) · contact_messages · audit_log
```

Key rules enforced **by the database**, not only by the code:

* One open application per student per cohort (unique partial index `enrollments_one_open_per_cohort`).
* An enrollment's `course_id` must be its cohort's course (composite foreign key).
* Statuses, languages, delivery modes, weekdays, amounts, lengths and URL formats are `CHECK`-constrained.
* `payments` has a unique `(method, provider_reference)` so a Telebirr or Chapa callback can never be recorded twice.

### Enrollment states

```
submitted ──request_info──> info_requested ──student replies──> submitted
submitted / info_requested ──approve──> approved ──(Phase 3: payment confirmed)──> active ──> completed
submitted / info_requested ──reject──> rejected
approved ──cancel──> cancelled            submitted / info_requested / approved ──student withdraws──> withdrawn
```

* **Approval does not grant course access.** Only `active` will, and only Phase 3 (payment) sets it.
* Seats are held by `approved`, `active` and `completed`. Pending applications do not block other applicants.
* Approval locks the cohort row (`SELECT … FOR UPDATE`) before counting seats, so simultaneous approvals cannot
  overfill a cohort (covered by a concurrency test).
* The price is copied from the chosen plan **on the server** at submission (`quoted_amount`, `quoted_months`);
  anything the browser sends about price or status is ignored.

### Pricing

`course_price_plans` holds up to one `monthly` and one `full_course` plan per course. Initial configuration:
1,000 ETB per month for every course, and 1,500 ETB for the two-month AI Mastery course paid up front. An empty
price in the admin form switches a plan off (the row is kept because applications refer to it).

## Security

| Concern | Measure |
|---|---|
| Passwords | scrypt (N=16384, r=8, p=1), per-password salt, constant-time comparison, same timing for unknown emails |
| Sessions | 256-bit random token in an `HttpOnly`, `SameSite=Lax`, `Secure` (production, `__Host-` prefix) cookie; only its SHA-256 is stored; new session on every sign-in; all sessions revoked on password reset and suspension; others revoked on password change |
| CSRF | Double-submit token on every form + `Origin` / `Sec-Fetch-Site` check |
| Authorisation | Roles are read from the database on every request; `requireRole()` on every protected route; registration can only create students; admins cannot remove their own admin role and the last admin is protected |
| Input / output | Every field validated and normalised server-side (`lib/validate.js`); all SQL parameterised; all output escaped; legal-page text is rendered as escaped paragraphs, never as HTML |
| Headers | Strict CSP (no inline scripts or styles, no third-party scripts), `frame-ancestors 'none'`, HSTS, `nosniff`, referrer and permissions policies |
| Abuse | Database-backed rate limits (sign-in per address and per account, registration, password reset, contact form, applications, admin actions); honeypot on the contact form; reset and verification tokens are hashed, single-use and expire |
| Enumeration | Forgot-password answers identically for unknown addresses. (Registration does say when an email is taken, a deliberate usability trade-off.) |
| Database | Private schema not exposed by Supabase's API; Supabase API roles hold no privileges; Row Level Security on every table admitting only `academy_app`; `academy_app` has only the privileges Phase 1 needs (no `DELETE` on users or courses, append-only audit log, read-only payments and certificates); the migration verifies all of this and aborts otherwise |
| Secrets | Only in environment variables; `.env` is git-ignored; no key ever reaches the browser |
| Audit | Role changes, suspensions, course and cohort changes, publishing, enrollment decisions, page edits and password resets are recorded in `audit_log` with the actor and a hashed network address |
| Privacy | Network addresses are stored only as keyed hashes; personal pages are sent with `Cache-Control: no-store` |

## Learning platform (Phase 2)

**Who sees what.** Course content is defined per course; deadlines, sessions, attendance and announcements per cohort.
A student can open a course only with an **active** (or completed) enrollment; an approved application is not
enough. Instructors manage the courses they are assigned to (`course_instructors`) and teach the cohorts they are
assigned to (`cohort_instructors`); admins can do everything. Every rule lives in `src/services/access.js` and is
checked on the server for every request; a resource the requester may not see answers 404, so its existence is not
revealed.

**Progress.** A course's required items are its *published lessons inside published modules*. A lesson counts only
when the student marks it complete (an exercise or assignment lesson needs an attempt or submission first).
`lesson_progress` has the primary key `(enrollment_id, lesson_id)`, so completing twice is a no-op; composite foreign
keys stop progress being recorded against a lesson of another course.

**Assignments.** One `submissions` row per student per assignment, plus an immutable `submission_versions` row and
files per (re)submission. Late work is flagged or refused per assignment. States: submitted, under review, revision
requested, graded; a student can resubmit only while submitted or when a revision is requested. Every grade and
review action is kept in `grade_history` and the audit log.

**Exercises.** Single/multiple choice, true/false, short answer, matching and ordering are graded on the server; the
answer key and hidden tests never reach the browser. Open short answers and (without a code runner) code answers go to
the instructor. Attempt limits are enforced under an advisory lock so double submits cannot exceed them.

**Running student code.** Never on the application server.
* *Practice*: Pyodide (Python compiled to WebAssembly) in a dedicated Web Worker in the student's own browser, served
  with its own CSP (`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'`). After start-up the
  worker deletes its network APIs (fetch, XHR, WebSocket, nested Workers...) and refuses to run if it cannot; the page
  kills it after 8 seconds and caps output. Browser test results are informational only.
* *Grading*: optionally an isolated Judge0-compatible service (`src/services/coderunner.js`) runs the answer against
  every test, with CPU, time, memory and no-network limits. If it is missing or down, the answer goes to review.

**Files.** Private Supabase Storage bucket (or a local folder in development). Uploads are parsed with hard limits,
identified by their **content** (magic bytes), stored under random keys, and recorded in `materials` /
`submission_files`. Downloads always go through the site (`/files/:id`, `/submission-files/:id`), which re-checks
permission each time and sends `nosniff` and a sandboxing CSP. Only an allowlist of types is accepted (no SVG or
executables); text-like files, including HTML and code, are always delivered as plain text, never rendered. Multipart bodies are parsed before the CSRF check so uploads carry the same
token as every other form.

**Notifications.** In-app (`notifications`, the bell in the header) for new lessons, assignments, grades, revisions,
reviews, announcements and class changes. The same events are emailed only when email is configured; otherwise
nothing pretends to have been sent. The daily cron adds deadline reminders (once per student per assignment, via
`deadline_reminders`).

**Code editor.** CodeMirror 6, bundled once with esbuild (`npm run build:editor` → `public/js/editor.bundle.js`).
It injects its styles in `<style>` tags carrying a per-response CSP nonce; inline style attributes and inline
scripts remain forbidden.

## Business operations (Phase 3)

**Payments** (`services/payments.js`). A student reports a payment for an approved application; the amount and billing
period always come from the server (the price quoted when they applied). Staff approve or reject. Approval, enrollment
activation and a gapless receipt number (`EL-YYYY-NNNNNN`) happen in one transaction with row locks. The database itself
guards the money: amounts, currency and owner of a payment cannot be updated by the app role (column-level grants);
a trigger writes every status change to `payment_events` and refuses impossible transitions (e.g. rejected ->
approved); unique indexes stop one transaction reference or provider transaction from backing two live payments, and
allow only one open payment per enrollment; refunds can never exceed the payment.

**Receipt checks** (`services/receipt-check`). For Telebirr and CBE methods the official receipt is read and compared
(receiver, amount in cents, currency, status, date, transaction id). Telebirr receipts only answer Ethiopian networks,
so a relay in Ethiopia (`scripts/receipt-relay.js`) claims queued checks from `/api/relay/*` (bearer token), fetches only
the official hosts, and returns the raw page; the server parses and decides. It informs staff; it never approves.

**Chapa** (`services/providers`). Built from Chapa's documentation: checkout with our `tx_ref` and the quoted amount;
the return page, the callback and signed webhooks all lead to one idempotent `finalize()` that trusts only Chapa's
verify API. Telebirr's merchant API is not connected (it needs merchant onboarding and its official documentation).

**Certificates** (`services/certificates.js`). Eligibility is computed from real records against per-course rules.
Certificates freeze name, course and signatory at issue time; their public ID (60 random bits) and QR verification
code (128 bits) are not guessable, and the public lookup is rate-limited. The app role can only insert certificates
and set the revocation columns; history is append-only. PDFs (receipts and certificates, `services/documents.js`) are
generated on request from the database, with Ethiopic and Latin fonts.

**Analytics** (`services/analytics.js`). Aggregate SQL over live data with date and course filters; revenue rules in
[OPERATIONS.md](OPERATIONS.md). CSV exports neutralise spreadsheet formulas.

**Email** (`services/mailer.js`). Branded HTML plus text for every message, a delivery log per recipient, dedupe keys,
retries for failures, preferences for optional categories. Security emails keep no body.

**Settings** (`services/settings.js`). Declared keys with types and limits, validated, cached for 30 seconds, every
change audited with before/after values. Secrets are never settings.

**Machine endpoints** (`routes/api.js`) are mounted before cookies and CSRF: they never act as a signed-in user and
authenticate themselves (relay token, Chapa signature + verification).

## Internationalisation

* Interface text: `locales/en.json` and `locales/am.json` (760 keys each; a test fails if they diverge or if any
  key used in the code is missing).
* Content: `course_translations`, `*_en` / `*_am` columns and `pages` rows. Amharic falls back to English field
  by field, so a course can be published before its translation is finished.
* Typography: Geist for Latin text, Noto Sans Ethiopic for Ge'ez script (loaded only when Ethiopic characters
  appear, via `unicode-range`), with larger line height and no negative letter-spacing for Amharic.

## Design system

`public/css/app.css` defines the tokens (colour, type scale, spacing, radii, shadows, motion) and the components
(buttons, form controls, cards, badges, alerts, empty and error states, navigation, dropdowns, modal dialog,
tables, stat tiles, timelines, pagination). Direction: near-black surfaces, a single electric-blue accent derived
from the emblem, one decorative layer (the blueprint grid in the hero), restrained motion that is switched off for
users who prefer reduced motion, visible focus states, and WCAG AA contrast for text.

## Decisions

| Decision | Why |
|---|---|
| Express + server-rendered pages, not a SPA framework | Matches the team's existing, hardened stack; fast on slow mobile connections; indexable by search engines; no build step |
| Server is the only database client | One place to enforce permissions; no Supabase keys in the browser |
| Rate limits in the database | Serverless functions share no memory; the database is the shared state |
| Schema-qualified SQL everywhere | Safe behind Supabase's transaction pooler, which Vercel needs |
| `uuid` primary keys | Ids in URLs cannot be enumerated |
| Text + `CHECK` instead of enum types | New statuses (e.g. Phase 3) are a one-line migration |
| Courses seeded by migration | The three programs are real configuration, editable afterwards; no hard-coded course pages |
