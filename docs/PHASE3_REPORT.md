# Phase 3 report: business, automation and scale

Branch `phase-3` (on top of Phase 2). Audit and plan: [PHASE3_AUDIT.md](PHASE3_AUDIT.md), approved on 29 Nov 2026 with
the recommended defaults, plus the Telebirr/CBE receipt checker requested the same day.

## Features implemented

**Payments**
* Payment methods configured by administrators (bank transfer, Telebirr, cash, other): accounts, bilingual instructions,
  whether a reference and/or a receipt file is required, optional automatic receipt check. Nothing is pre-filled.
* Students pay after acceptance: the application page shows the amount due (from the quoted price plan), the period it
  covers, the methods and instructions, and a form for the transaction reference and receipt file. Payment history,
  payment detail with status history, cancellation of an own pending report, PDF receipts.
* Administrators: queue with search and filters (status, course, method, date), payment detail (evidence, automatic
  check result, reference-reuse warning, history, staff note), approve / reject (reason shown to the student) / under
  review / cancel, refunds (partial or full, optional enrollment cancellation), cash payments recorded directly, and an
  audited "activate without payment" override that requires a reason.
* Approval activates the enrollment and issues a gapless receipt number in the same transaction; notifications and
  emails follow. Monthly plans: one payment per month with continuous billing periods, "paid in full" detection, and
  payment-due reminders.
* Receipts: branded PDF from the verified record (legal name and TIN from settings), showing refunds.

**Payment integrations**
* Telebirr and CBE **receipt checks**: the official receipt (Telebirr receipt page; CBE receipt JSON) is read and
  compared with the expected receiver, amount, currency, status, date and transaction id. Telebirr only answers Ethiopian
  networks, so a **relay** (`npm run receipt-relay`) runs on a computer in Ethiopia and talks to the website over a
  token-authenticated API. Also usable alone from the command line (`npm run check-payment`). Never approves anything.
* **Chapa** online checkout, built from Chapa's developer documentation (read 29 Nov 2026): initialize with our tx_ref
  and the quoted amount, confirmation only through Chapa's verify API (amount, currency, tx_ref and mode must match),
  signed webhooks (x-chapa-signature / chapa-signature), idempotent processing of return page + callback + webhook,
  retries when Chapa is down, handling of payments for applications withdrawn meanwhile.
* **Telebirr merchant API**: not connected. Ethio Telecom gives its documentation to onboarded merchants only; the
  settings page states this. Manual Telebirr payments with automatic receipt checks work today.

**Certificates**: per-course requirements (lessons, assignments, exercises, attendance, optional average score,
administrator approval), eligibility report per cohort, issuing by administrators or self-claim when allowed, PDF
certificate (A4 landscape, logo, name in Ethiopic and/or Latin script, signatory, ID, QR code), student certificates
page, public verification page (by ID or QR, minimal data, rate-limited), revocation with reason (shown on the page and
as a watermark), history.

**Analytics and reports**: business overview; revenue (verified gross, refunds, net, waiting payments) per currency, by
month, course, cohort and method; student funnel and monthly registrations/applications; course table (applications,
learners, capacity use, completion, lessons done, work submitted, attendance); date and course filters; CSV exports
(payments, revenue, refunds, applications, courses, certificates, audit log).

**Administration**: business figures on the overview, payments, certificates, analytics, email log and settings
sections; audit log with filters and CSV export.

**Communication**: branded responsive HTML for every email (built from the text, which is kept as the plain part), log
per recipient (sent / failed / skipped), daily retries, duplicate protection, welcome email, class reminders, payment,
enrollment and certificate emails, notification preferences (optional categories only).

**Settings**: academy name, legal name, TIN, contact email (shown on the public site), phone, address; accepted
currencies, oldest receipt accepted, receipt note, reminder days, Chapa switch; automatic approval of applications;
certificate issuer line and default signatory; email sender name and footer. Validated, cached, audited.

## Database migration

`migrations/0005_business.sql` (non-destructive; existing manual payments from Phase 2 are kept and mapped):
`settings`, `payment_methods`, payments extended (course, cohort, method, references, evidence, verification fields,
billing period, refunded amount, automatic check result), `payment_events` + status trigger, `refunds`,
`receipt_counters`, `receipts`, `receipt_checks`, `provider_transactions`, `webhook_events`, `certificate_rules`,
certificates extended (snapshots, signatory, evidence) + `certificate_events`, `email_log`, `notification_preferences`,
analytics indexes. Row-level security and least-privilege grants as before; the migration checks itself, including that
financial history tables are append-only for the application role.

## Security improvements

* Money is guarded by the database: immutable amounts/owners (column grants), trigger-enforced status transitions with
  history, unique live references and provider transactions, one open payment per enrollment, refund ceiling,
  gapless receipts, append-only events/refunds/receipts/certificate history.
* Nothing from the browser decides money: amounts, periods, currencies and statuses are computed on the server;
  automatic checks and provider callbacks only trigger server-side verification.
* Machine endpoints (relay, webhooks) are outside the cookie/CSRF stack and authenticate themselves; webhook payloads
  are size-limited, signature-checked, recorded, and idempotent.
* Certificates: unguessable IDs, rate-limited public lookup, minimal public data, revocation that cannot be undone by
  the app role.
* Outbound requests only to fixed official hosts (Telebirr/CBE receipts, Chapa API), without redirects, with timeouts
  and size limits. Chapa checkout links are accepted only on chapa.co.
* CSV exports neutralise spreadsheet formulas; exports and every financial, certificate and settings action are
  audited. Security emails keep no content in the log.
* Removed a setting that had no effect (time zone) rather than leaving a misleading control.

## Performance

Progress for whole cohorts in two queries instead of two per student (cohort hub, certificate reports); indexes for
payments by status, course, cohort, user and verification date, refunds by date, enrollments and users by date; all
lists paginated; analytics are aggregate SQL over indexed columns.

## Tests executed

Run on 29 Nov 2026 in this container (PostgreSQL 16, Chromium via Playwright):

| Suite | Result |
|---|---|
| `npm test` (Phase 1-3 server tests, 14 files) | **113 passed, 0 failed** |
| `npm run test:ui` (browser tests, 3 files, phone and desktop widths) | **23 passed, 0 failed** |
| Backup and restore drill (`scripts/backup.sh`, `age`, `pg_restore` into a new database) | row counts matched; app role works; payment-amount protection still enforced after restore |

New Phase 3 test files: `payments`, `providers` (fake Chapa implementing the documented API), `certificates`,
`analytics` (exact figures), `emails`, `receipt-check` (synthetic receipts), `ui/business`. See [TESTING.md](TESTING.md).
Bugs found and fixed through them included: validation errors rendered with status 200, pdfkit unable to embed WOFF2
fonts (TTF copies added), mixed Amharic/Latin names overlapping in PDFs, a missing email category in the database check,
a stale "we will contact you with payment instructions" message, and several layout details.

## Known limitations (honest list)

* **Nothing in Phase 3 has run against a real provider yet.** Telebirr/CBE receipt reading is built from three
  independent open-source readers and tested on synthetic receipts: the first real run must be done in Ethiopia with one
  known payment of each kind. Chapa is tested only against a fake of its documented API: try it with Chapa test keys
  before live keys. Email delivery, Supabase Storage and the Vercel deployment are still untested with real accounts.
* Older CBE receipts that only show an FT reference cannot be checked automatically (CBE's old service is reported down
  since July 2026); staff open the official link instead.
* Telebirr merchant API not connected (needs merchant onboarding and official documentation).
* One time zone (Addis Ababa) for dates and reports. ETB and USD are supported; there is no currency conversion.
* Unpaid months do not cut course access automatically; staff cancel the enrollment if needed.
* The academy logo and email texts are not editable from the admin area (logo files and texts live in the code and
  translations); name, legal details, sender name and footer are.
* On Vercel's free plan the daily job runs once a day, so reminders and email retries are daily.
* Very large announcements (hundreds of recipients) are emailed in one request; fine for current cohort sizes.
* Receipts are payment receipts, not VAT invoices; check fiscal requirements with an accountant.
* Amharic texts need review by a native speaker.

## Deployment, backups and operations

* Deployment and environment variables: [DEPLOYMENT.md](DEPLOYMENT.md), section 7.
* Day-to-day operations, financial reporting rules, relay, email, monitoring, backups and restore, incidents:
  [OPERATIONS.md](OPERATIONS.md).
* Receipt checker details and how to adjust it when Telebirr or CBE change their pages: [RECEIPT_CHECKER.md](RECEIPT_CHECKER.md).

## Remaining operational requirements (owner)

1. Choose plans: Vercel Pro and Supabase Pro are recommended for a paid business.
2. Create the Supabase project, run migrations 0001-0005, create the admin, deploy (DEPLOYMENT.md).
3. Enter the real payment accounts and instructions, legal name/TIN, certificate signatory, certificate requirements.
4. Configure email (SMTP) and test one message of each kind.
5. Start the receipt relay in Ethiopia and run one real Telebirr and one real CBE payment through it.
6. Optional: Chapa account, test keys first, then live keys and webhook.
7. Set up daily encrypted backups and an uptime monitor; practise a restore.
8. Have the Amharic texts and the privacy/terms pages reviewed.
