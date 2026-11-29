# Phase 3 audit and implementation plan

Audit of branch `phase-2` on 29 Nov 2026, before any Phase 3 code. Regression run first, in this container:
`npm test` **66/66 passed**, `npm run test:ui` **17/17 passed**.

## 1. Status of Phases 1 and 2

### Fully functional (tested end to end)
* Public site, catalog, course pages, FAQs, legal pages, contact form, English + Amharic.
* Accounts: registration, email verification, sign-in, password reset, sessions, roles (student/instructor/admin),
  suspension (signs the user out everywhere), last-admin protection, user search with pagination.
* Applications: submit → request info → approve (seat-checked under a lock) → activate → complete; reject, withdraw,
  cancel; full history in `enrollment_events`; prices are copied from the course plan by the server (`quoted_*`).
* Learning platform: builder, lessons, progress, assignments and grading, exercises, playground, sessions and
  attendance, resources, announcements, in-app notifications, deadline reminders, instructor and admin oversight.
* Security base: strict CSP, CSRF on every form (uploads included), scrypt, hashed session tokens, DB-backed rate
  limits, least-privilege DB role with RLS, append-only `audit_log` (the app role can only SELECT/INSERT it).

### Partially implemented
| Area | What exists | What is missing for Phase 3 |
|---|---|---|
| Payments | `payments` table (numeric(12,2), unique `(method, provider_reference)`); admins record a manual payment while activating an enrollment | Student payment submission, evidence upload, review queue, approve/reject, statuses as specified, status history, refunds, receipts, payment instructions |
| Certificates | `certificates` table (serial, verification code, revocation columns) | Eligibility rules, issuing, PDF, QR code, public verification, revocation UI. `unique (enrollment_id)` would block re-issuing after a revocation |
| Analytics | Admin overview counts (users, students, courses, cohorts, pending applications) and the Phase 2 learning page | Revenue (currency-separated), date ranges, trends, completion and attendance analytics, CSV export |
| Email | SMTP via Nodemailer; plain-text messages; failures are logged and swallowed | HTML branded templates, delivery log with status, retry, duplicate prevention, preferences |
| Settings | Contact email and similar values come from environment variables; legal pages and FAQs are editable | A settings area (academy info, payment methods and instructions, currencies, certificate branding, email texts) |
| Admin | Users, courses, cohorts, applications, FAQs, pages, messages, learning, audit log | Payments, certificates, analytics, settings sections; enrollment overrides with a recorded reason |

### Not started
Payment provider integrations (Telebirr, Chapa), certificate PDFs/QR, receipts, financial reports, backup tooling.

### Known issues and weaknesses found
1. **Payment statuses do not match the spec.** Existing values are `pending/succeeded/failed/refunded/cancelled`;
   Phase 2 activation writes `succeeded`. A migration must map these to the new set without losing history.
2. **The app role cannot UPDATE payments** (by design so far). Phase 3 needs controlled status changes: column-limited
   UPDATE plus an append-only `payment_events` history, so a status can never change silently.
3. **One certificate per enrollment forever** (unique constraint); must become "one *valid* certificate".
4. **N+1 queries**: the cohort hub and student dashboard compute progress one enrollment at a time. Fine for 30
   students; slow at a few hundred. Will be replaced by one grouped query.
5. **Time zone** is fixed to Africa/Addis_Ababa in forms (cohorts have a timezone column that is not used for input).
6. **Email** is text-only and a failed send is not retried or recorded anywhere.
7. **Nothing is deployed yet**; Supabase Storage, real email and Judge0 have never been exercised with real accounts.

## 2. Architecture assessment
The layered structure (routes → services → SQL in transactions, DB constraints as the last line of defence) holds up
and Phase 3 fits into it without rewrites: new services (`payments`, `providers/*`, `receipts`, `certificates`,
`analytics`, `settings`, `email templates`), new admin and student pages, one migration. Two small libraries are
needed: **pdfkit** (PDF receipts and certificates, embeds our Geist and Noto Sans Ethiopic fonts so Amharic names
print correctly) and **qrcode** (QR on certificates). No queues, caches or extra services: the daily cron and
on-request work are enough at this size.

### Hosting facts you need to know (not code issues)
* **Vercel Hobby is for personal, non-commercial use** under Vercel's terms. A paid academy is commercial, so
  production should be on **Vercel Pro**. Hobby also limits cron jobs to once a day (used for reminders, retries).
* **Supabase Free** pauses projects after a period of inactivity and does not give you the daily backups that the
  Pro plan includes. With real payments, the Pro plan (or the backup script below) is strongly recommended.
Please check current pricing and terms on their sites; I have not verified prices.

## 3. Database changes (one migration, `0005_business.sql`, non-destructive)
* `payment_methods`: admin-configured (bank transfer, Telebirr, Chapa, other): name, instructions (EN/AM),
  account details text, requires reference, requires evidence, currency, active, sort order. Seeded **empty**: no
  invented bank details.
* `payments` extended: course, cohort, method id, reference, evidence file, `status` in
  `pending | under_review | approved | rejected | cancelled | refunded`, submitted/verified timestamps, verifier,
  rejection reason, admin note, billing period. Existing rows mapped (`succeeded` → `approved`). Unique
  `(method, normalized reference)` stays, so one transaction reference can never be used twice.
* `payment_events` (append-only): every status change with actor, from, to, note.
* `refunds`: amount (≤ payment), reason, actor, date. Revenue = approved − refunds.
* `receipts`: gapless numbers per year (`EL-2026-000001`), issued only from an approved payment, voided (not deleted)
  if a payment is later refunded or reversed.
* `provider_transactions` and `webhook_events` (unique provider event id) for idempotent provider processing.
* `certificate_rules` per course: minimum lesson completion %, assignments submitted %, exercises attempted %,
  attendance %, minimum average score (optional), admin approval required yes/no, signatory name and title.
* `certificates`: unique only among non-revoked; random 128-bit public code; `certificate_events` history.
* `settings` (key/value with validation in code) and `email_log` (template, recipient, dedupe key, status, error,
  attempts); `notification_preferences` per user.
* Indexes for the analytics queries (payments by status/date/course, enrollments by date).

## 4. Payment integration requirements
* **Manual verification** (works on day one): student pays outside the platform using the instructions you enter,
  submits method + transaction reference (+ screenshot/PDF if the method requires it); an admin approves or rejects.
  Approval never happens automatically from an upload.
* **Chapa**: I could not read Chapa's official documentation from this environment (the network policy blocks
  `developer.chapa.co`). I will not build against remembered endpoints. To implement it I need that host allowed
  (I can propose the change) and ideally a Chapa account with **test keys**. Design: server-side checkout
  initialisation, our own unique `tx_ref`, confirmation only by Chapa's server-side verify call (never by the
  redirect), webhook signature check, idempotent processing, manual fallback always available.
* **Telebirr**: the official merchant API documentation is provided by Ethio Telecom to onboarded merchants; it is not
  publicly available in a form I can verify. I will build the provider interface, configuration screen, transaction
  log and reconciliation path, and clearly mark Telebirr as "not connected" until you have merchant credentials and
  the official documents. No pretend integration.

## 5. Security risks Phase 3 introduces, and the planned controls
| Risk | Control |
|---|---|
| Fake or reused payment proof | Human verification only; unique reference per method; evidence stored privately; reference reuse flagged |
| Unauthorized approval / financial access | Admin-only routes and services, re-checked in the service layer; every action audited; students see only their own payments (404 otherwise) |
| Double activation / double counting | Approval, enrollment activation and receipt numbering in one DB transaction with row locks; unique constraints |
| Forged provider callbacks | Signature verification + server-side verify call; webhook events stored with a unique id (replays ignored) |
| Certificate forgery / guessing | 128-bit random codes, rate-limited public lookup, revocation always shown, PDFs regenerated from DB records |
| Float rounding | Amounts kept as `numeric` in SQL and as integer cents in JavaScript; never `Number` arithmetic on money |
| Currency mixing | Every total grouped by currency; no conversion without explicit rates |
| Leaking receipts/certificates | Downloads permission-checked; public verification shows only name, course, dates, status |

## 6. Implementation plan (internal milestones)
1. **Settings and payment methods**: migration, settings service, admin settings pages (academy info, payment
   methods and instructions, certificate branding, email texts), audit on every change.
2. **Payments**: student "Pay" step on an approved application (price from the plan, instructions, reference,
   evidence upload), payment history; admin review queue with search/filters, approve/reject/cancel/refund,
   notes; approval activates the enrollment in the same transaction (capacity, cancelled and duplicate cases
   handled); notifications and emails; receipts (PDF) for approved payments only. Monthly plans: each month is a
   payment with a billing period; the student sees what is paid and what is next.
3. **Provider layer**: common interface, `provider_transactions`, webhook endpoint with signature checks and
   idempotency; Chapa adapter once docs and test keys are available; Telebirr adapter scaffold marked not connected.
4. **Certificates**: per-course rules, eligibility report per cohort, issue (single or batch, optional approval),
   PDF with QR, student certificates page, public `/verify` page (rate-limited), revoke with reason, history.
5. **Analytics and reports**: business overview, revenue (verified vs pending vs refunded, per currency, by
   course/cohort/method/month), student and course analytics, date filters, CSV exports.
6. **Communication**: branded responsive HTML email templates (welcome, verification, password reset, enrollment,
   payment status, receipts, class and deadline reminders, certificates), email log with retry and dedupe,
   notification preferences (security emails always on).
7. **Admin operations**: payments, certificates, analytics and settings sections; enrollment override with reason;
   audit log filters and CSV export.
8. **Hardening, performance, production readiness**: fix the N+1 progress queries, indexes, pagination; security
   review; backup script (`pg_dump`, encrypted) and restore drill; runbook; full tests (payments, certificates,
   analytics, security, regression); final report.

## 7. Defaults I recommend (approve as-is or change)
1. **Pay after acceptance**: the payment step opens once an application is approved (the seat is held), so you keep
   vetting students. Optional setting to accept applications automatically for open cohorts.
2. **Monthly plan**: the first approved payment activates access; later months are tracked and reminded; an admin
   pauses access manually if a month is not paid (no automatic lock-out).
3. **Certificate rule defaults** (editable per course): 80% of lessons completed, 80% of assignments submitted,
   75% attendance, admin approval required.
4. **Receipts and certificates as PDF**, numbered and verifiable.
5. **ETB only** at launch; USD can be enabled in settings later, always reported separately.

## 8. What only you can provide
* Payment details to show students (bank name, account name and number, Telebirr merchant/short code), entered in the
  new settings screen, not in code.
* Chapa: whether you have an account, and test keys (entered as environment variables, never in chat).
* Telebirr: whether Eagle Labs is an onboarded merchant, and the official API documents if so.
* Certificate signatory name and title (and a signature image if you want one).
* Decision on Vercel Pro / Supabase Pro for production.
