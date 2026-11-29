# Operations guide

How to run Eagle Labs Academy day to day: payments, certificates, communication, monitoring, backups and incidents.
For installation and environment variables see [DEPLOYMENT.md](DEPLOYMENT.md).

## Daily routine (10 minutes)

1. **Admin > Overview**: payments to verify, approved students waiting to pay, failed emails.
2. **Admin > Payments** (filter *Waiting for verification*): verify each payment (below).
3. **Admin > Email log** (filter *Failed*): if anything failed, check the SMTP settings, then *Retry failed emails*.
4. Once a week: **Admin > Audit log** filtered on *payment* and *certificate*, to review who did what.

## Verifying a payment

Students pay outside the platform (bank transfer, Telebirr) using the accounts you entered under
**Admin > Settings > Payments > Payment methods**, then send the transaction reference (and a screenshot or PDF when the
method asks for one).

1. Open the payment. Compare **amount**, **reference** and, for evidence files, the receipt image.
2. **Automatic receipt check** (Telebirr / CBE methods): the relay in Ethiopia reads the official receipt and shows
   *Receipt matches*, *Receipt does not match* (with the reason), or *Check by hand*. It never approves anything.
   *Open the official receipt* opens the Telebirr/CBE page itself (from a computer in Ethiopia).
3. If the same reference was used by someone else, the page shows a red warning. A reference can back only one live
   payment; the database refuses a second one.
4. **Confirm the money is in the academy's account** (bank statement / Telebirr history). Then **Approve**.
   Approval, enrollment activation and the receipt number happen together; the student is notified and can download
   the receipt.
5. Otherwise **Reject** with a reason the student will read. The student can submit corrected details.

Cash or a transfer you confirmed yourself: open the application and use **Record a payment received** (it is approved at
once and gets a receipt). **Activate without payment** exists only for scholarships or agreed exceptions and always
requires a written reason (audit log).

Monthly plans: each month is a separate payment covering one month from where the previous one ended. Students get an
in-app (and email) reminder a few days before their paid period ends (Settings > Payments > reminder days). Access is
not cut automatically; if a month stays unpaid, cancel the enrollment from the application page.

### Refunds
Open the approved payment > **Record a refund** after the money was actually sent back. Partial refunds are allowed; a
full refund marks the payment *Refunded*. Tick *Also cancel the enrollment* to remove course access. Refunds cannot be
edited or deleted (financial history is append-only); the receipt stays valid and shows the refund.

### Online payments (Chapa)
When `CHAPA_SECRET_KEY` and `CHAPA_WEBHOOK_SECRET` are set and *Offer online payment with Chapa* is on, students can pay
online. These payments are confirmed only by Chapa's verification API (amount, currency and reference must match) and
are approved automatically with a receipt. If a payment arrives for an application that was withdrawn meanwhile, it is
recorded as *Waiting for verification* with a note: refund it or reinstate the student.

## Financial reporting rules

| Term | Meaning | Counted when |
|---|---|---|
| Payment submitted | A student reported a payment (pending / under review) | never counted as revenue |
| Payment verified | Approved by staff, or confirmed by Chapa | gross revenue, on the **verification date** |
| Refund recorded | Money returned to the student | subtracted on the **refund date** |
| Net revenue | Gross verified − refunds | per currency, never mixed |

Rejected and cancelled payments are never revenue. ETB and USD are always reported separately; there is no conversion.
Amounts are stored as exact decimals (numeric(12,2)) and compared in integer cents in code. Receipt numbers
(`EL-YYYY-NNNNNN`) are gapless per year. Exports: **Admin > Analytics > Reports (CSV)**.

## Certificates

Each course has requirements (**Admin > Certificates > Requirements per course**): lessons completed, assignments
submitted, exercises attempted, attendance, optional average score, and whether an administrator must issue each one.

- **Issue**: Admin > Certificates > open a cohort. Eligible students have an *Issue* button. If the course does not
  require approval, eligible students can get their certificate themselves from their Certificates page.
- **Verify**: anyone can check a certificate at `/en/verify` with the ID printed on it (EL-XXXX-XXXX-XXXX) or by scanning
  the QR code. The page shows only name, course, dates and status.
- **Revoke** (e.g. plagiarism): open the certificate > *Revoke* with a reason. It shows as revoked on the verification
  page and on the PDF. A new certificate can be issued later if justified.

Set the default signatory under **Settings > Certificates** (and per course if different) before issuing.

## Receipt relay (Telebirr / CBE checks)

Telebirr receipt pages only answer Ethiopian networks, so a small program runs on a computer **in Ethiopia** (an office
PC that stays on, or a server hosted in Ethiopia). It only makes outgoing HTTPS requests.

```bash
ACADEMY_URL=https://<your-domain> RECEIPT_RELAY_TOKEN=<same value as on Vercel> npm run receipt-relay
```

Run it as a service (Windows Task Scheduler at log-on, or systemd on Linux). If it is off, payments simply show
*Waiting for the receipt relay*; staff verify by hand as usual. If Telebirr or CBE change their receipt pages, checks
show *Receipt unreadable*: see [RECEIPT_CHECKER.md](RECEIPT_CHECKER.md) to capture a sample and adjust the reader.

## Email

Every email is logged (**Admin > Email log**) with its status: *Sent* (accepted by the mail server), *Failed* (retried by
the daily job, up to 3 attempts in 2 days) or *Skipped* (mail not configured). Security emails (verification, password
reset) keep no content and are not retried; the user requests a new link. Students choose optional emails (learning,
reminders, announcements) in their account; payment, enrollment, certificate and security emails are always sent.

## Daily job

Vercel Cron calls `/api/cron/cleanup` once a day (06:17 Addis Ababa). It: removes expired sessions and tokens, sends
assignment deadline reminders, class reminders for the next 30 hours, payment-due reminders, retries failed emails,
and expires abandoned online checkouts. Every reminder is sent at most once.

## Monitoring

- **Uptime**: point a free monitor (e.g. UptimeRobot) at `https://<your-domain>/api/health` (answers `{"ok":true}`
  when the app and database respond).
- **Errors**: Vercel > Project > Logs. The app logs structured JSON lines with `"level":"error"`; search for
  `unhandled error`, `email send failed`, `chapa`.
- **Business signals**: failed emails and waiting payments are on the admin overview.

## Backups and restore

**Database.** Supabase Pro includes daily backups (and optional point-in-time recovery). In addition, or on the free
plan, run the encrypted backup script from a trusted computer at least daily:

```bash
age-keygen -o academy-backup-key.txt    # once; keep this PRIVATE key offline (USB stick in a safe), never on the server
```

```bash
BACKUP_DATABASE_URL='postgresql://postgres.<ref>:<db-password>@<host>:5432/postgres' BACKUP_AGE_RECIPIENT=age1... BACKUP_DIR=~/academy-backups scripts/backup.sh
```

Keep at least 30 days of backups in two places (e.g. the computer and an external drive or cloud folder). Delete older
ones by hand.

**Restore** (tested on 29 Nov 2026 against a copy of the development database: row counts matched, the app role could
read data and the payment-amount protection was still in force):

1. Create the target database (a new Supabase project for disaster recovery, or a scratch database to inspect).
2. Make sure the `academy_app` role exists there (`create role academy_app login password '...'`).
3. Restore:
   ```bash
   age --decrypt -i academy-backup-key.txt academy-<time>.dump.age | pg_restore --no-owner --dbname='postgresql://postgres...'
   ```
4. Point `DATABASE_URL` (Vercel) at the restored database, redeploy, open `/api/health`.

**Files** (payment evidence, submissions, lesson files) are in the private Supabase Storage bucket. Supabase does not
include Storage in database backups: download the bucket periodically (Supabase dashboard or the Supabase CLI) and keep
it with the database backups.

**Practise a restore** into a scratch database every three months.

## Incidents

| Situation | What to do |
|---|---|
| Site down | Check `/api/health`, Vercel status, Supabase status. A paused Supabase free project must be restored from its dashboard. |
| Payment approved by mistake | Record a full refund (or, if no money moved, record the refund with the reason "approved in error") and cancel the enrollment if needed. History is never edited. |
| Leaked secret (database password, Chapa key, relay token, SMTP password) | Rotate it at the provider, update the Vercel environment variable, redeploy. For a leaked relay token also update the relay computer. |
| Suspicious admin activity | Audit log filtered by the person; suspend the account under Users (signs them out everywhere); change your own password. |
| Certificate forgery reported | Look up the ID on `/en/verify`. A certificate that is not found there was not issued by the academy. |
| Telebirr/CBE checks unreadable | Verify by hand; capture a sample (`npm run check-payment -- ... --save file`) and update the reader. |
