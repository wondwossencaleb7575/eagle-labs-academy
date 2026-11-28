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
                              ├─ course_modules (curriculum; Phase 2 lessons attach here)
                              ├─ course_price_plans (monthly | full_course)
                              ├─ course_instructors
                              ├─ faqs (course-specific; course_id null = general FAQ)
                              └─ cohorts ─┬─ cohort_schedule_slots (weekday + times)
                                          ├─ cohort_instructors
                                          └─ enrollments
announcements · materials · payments · certificates   (foundation for Phases 2 and 3)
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

## File uploads (design; upload screens arrive with Phase 2 materials)

Files will live in a **private** Supabase Storage bucket. The server alone holds the storage key, validates type
(by content, not extension) and size before upload, records metadata in `materials`, and serves downloads as
short-lived signed URLs after checking that the requester is enrolled (`active`) or teaches the cohort. Phase 1
course covers use a site path (`/img/courses/...`) or an `https://` link, validated server-side.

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
