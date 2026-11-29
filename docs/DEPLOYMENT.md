# Deployment: Supabase + Vercel

Time needed: about 30 minutes. You need a Supabase account, a Vercel account connected to GitHub, and (for email)
a Gmail account with two-step verification turned on.

> **Vercel plan.** Vercel's free Hobby plan is meant for personal, non-commercial projects. A paid academy is a
> commercial use, so move the project to Vercel Pro before taking real students' fees. The code runs the same on
> both plans, and also runs on any Node host (Render, Railway, a VPS) with `npm start`.

> **Quick test deployment without a terminal:** follow [deploy/README.md](../deploy/README.md) (Supabase SQL editor
> + Vercel dashboard). The steps below are the full production procedure.

## 1. Create the database (Supabase)

1. Create a new Supabase project. Choose the region closest to your students and a strong database password.
2. Leave **Settings > API > Exposed schemas** as it is. The app uses a private schema called `academy` that must
   **not** be added there.
3. In **Connect**, copy two connection strings:
   * **Session pooler** (port 5432), user `postgres.<project-ref>`: used once, from your computer, for migrations.
   * **Transaction pooler** (port 6543): used by Vercel.

## 2. Run the migrations (from your computer)

```bash
git clone <this repository> && cd eagle-labs-academy
npm ci
MIGRATION_DATABASE_URL='postgresql://postgres.<ref>:<db-password>@<pooler-host>:5432/postgres' \
DATABASE_SSL=no-verify npm run migrate
```

This creates the schema, the three programs with their prices, the FAQs and the legal pages, and the restricted
`academy_app` role. The security migration checks itself and stops if any protection is missing.

Then, in the Supabase **SQL editor**, give the app role a password (generate a long random one):

```sql
alter role academy_app with password '<long random password>';
```

## 3. Create the first administrator

```bash
DATABASE_URL='postgresql://academy_app.<ref>:<app-password>@<pooler-host>:6543/postgres' DATABASE_SSL=no-verify \
ADMIN_EMAIL='you@example.com' ADMIN_NAME='Your Name' ADMIN_PASSWORD='<a long password with a number>' \
npm run create-admin
```

## 4. Email (Gmail)

1. In the Google account that will send mail: **Security > 2-Step Verification > App passwords**, create one.
2. Keep the 16-character app password for the next step. Never use the account's normal password.

## 5. Deploy on Vercel

1. **Add New > Project**, import the GitHub repository. Framework preset: **Other**. Leave build settings empty
   (`vercel.json` already sets them).
2. **Environment Variables** (Production):

| Name | Value |
|---|---|
| `NODE_ENV` | `production` |
| `APP_URL` | your site address, e.g. `https://academy.example.com` (no trailing slash) |
| `APP_SECRET` | 64 random characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `DATABASE_URL` | transaction pooler string with user `academy_app.<ref>` and the app password |
| `DATABASE_SSL` | `verify` with `DATABASE_CA` set (recommended), or `no-verify` |
| `DATABASE_CA` | Supabase root certificate (Database > Settings > SSL), with line breaks written as `\n` |
| `GMAIL_USER` | the sending Gmail address |
| `GMAIL_APP_PASSWORD` | the app password from step 4 |
| `STAFF_INBOX` | where contact messages and new-application notices go |
| `CRON_SECRET` | another random string (protects the daily cleanup job and deadline reminders) |
| `SUPABASE_URL` | Project URL (Project Settings > API), for file storage |
| `SUPABASE_SERVICE_ROLE_KEY` | the **service_role** key, server only (it never reaches browsers) |
| `STORAGE_BUCKET` | `academy-private` (or the name of your private bucket) |
| `CODE_RUNNER_URL`, `CODE_RUNNER_TOKEN` | optional, see "Code verification" below |

Do **not** add `MIGRATION_DATABASE_URL` to Vercel.

3. Deploy. Then open `https://<your-domain>/api/health`: it should answer `{"ok":true}`.
4. Sign in with the administrator account, then:
   * **Cohorts > New cohort** for each course you are opening (dates, Mon/Wed/Fri or Tue/Thu/Sat times, capacity,
     location for in-person and hybrid), set **Applications** to *open*.
   * **Users**: give instructors the *instructor* role, fill in and publish their profiles, assign them to courses
     and cohorts.
   * Review the **Privacy policy** and **Terms** pages (have them checked by a lawyer) and the Amharic texts.
5. Add your domain in **Vercel > Settings > Domains**.

The daily cleanup (`/api/cron/cleanup`, configured in `vercel.json`) removes expired sessions, used links and old
rate-limit counters.

## 6. Learning platform (Phase 2)

**File storage.** Supabase > Storage > **New bucket**: name `academy-private`, **Public bucket: off**. Nothing else to
configure: the site uploads with the service-role key and serves each download itself after checking that the
person is enrolled in (or teaches) that course or cohort. Without storage settings, file uploads are switched off and
teachers can still add links and video embeds. Vercel accepts requests up to 4.5 MB, so single uploads are limited
to 4 MB there (`MAX_UPLOAD_MB`); share larger files (recordings) as Google Drive / YouTube / Vimeo links.

**Code verification (optional).** Students practise with Python running inside their own browser (Pyodide, served
from `/pyodide`, no setup). For *graded* code questions, answers can be checked on the server against hidden tests
by an isolated [Judge0](https://judge0.com) service, self-hosted or hosted (RapidAPI). Set `CODE_RUNNER_URL` and
`CODE_RUNNER_TOKEN` (and for RapidAPI `CODE_RUNNER_TOKEN_HEADER=X-RapidAPI-Key`, `CODE_RUNNER_HOST`). Without it, code
answers are marked "waiting for review" and the instructor scores them. Student code never runs on the Vercel server.

**Activating students.** After approving an application and receiving payment, open the application and use
**Activate enrollment** (optionally recording the amount, method and reference). Only *active* students can open
courses. Online payments come in Phase 3.

**Deadline reminders.** The daily Vercel Cron job also sends one reminder per student for assignments due within the
next 48 hours (in-app, and by email when email is configured).

## 7. Business operations (Phase 3)

**Before going live with real money:** Vercel's free Hobby plan is for non-commercial use, and Supabase's free plan
pauses inactive projects and has no daily backups. Use Vercel Pro and Supabase Pro (check current prices and terms).

1. Apply migration `0005_business.sql` (`npm run migrate`, as in step 2).
2. Extra environment variables on Vercel (all server-only):

| Name | Value |
|---|---|
| `RECEIPT_RELAY_TOKEN` | 64 random characters, shared with the receipt relay in Ethiopia |
| `RECEIPT_CHECK_MODE` | leave unset (`relay`); `off` disables automatic receipt checks |
| `CHAPA_SECRET_KEY` | optional: Chapa dashboard > Settings > API keys (test keys contain `_TEST`) |
| `CHAPA_WEBHOOK_SECRET` | optional: the secret hash you set in Chapa > Webhooks, with URL `https://<your-domain>/api/webhooks/chapa` |

3. Sign in as admin and go to **Settings**: academy details (legal name and TIN appear on receipts), payment methods
   (the academy's real accounts and instructions), certificate signatory, email sender name. Then switch on
   *Offer online payment with Chapa* if you configured it.
4. Set certificate requirements per course (**Admin > Certificates**).
5. Start the receipt relay on a computer in Ethiopia (see [OPERATIONS.md](OPERATIONS.md)).
6. Set up backups (see [OPERATIONS.md](OPERATIONS.md), "Backups and restore") and an uptime monitor on `/api/health`.

The PDF fonts in `assets/fonts` are bundled into the serverless function by `vercel.json` (`includeFiles`).

## Updating

* Code: push to the main branch; Vercel redeploys.
* Database changes: new files in `migrations/` are applied with `npm run migrate` from your computer **before**
  deploying code that needs them.

## Troubleshooting

| Symptom | Check |
|---|---|
| `/api/health` returns 503 | `DATABASE_URL` user must be `academy_app.<ref>`; password set with `alter role`; port 6543 |
| `self-signed certificate` errors | set `DATABASE_CA` correctly, or use `DATABASE_SSL=no-verify` |
| No emails arrive | Gmail app password, `GMAIL_USER`; check spam; the Vercel function log shows `email send failed` with a code |
| "This form expired" on every form | `APP_URL` must be the real https address; cookies are `Secure` in production |
| "File uploads are not set up" | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and a private bucket named like `STORAGE_BUCKET` |
| Upload fails with "too large" on Vercel | keep files under 4 MB there, or share a link |
| Code answers always wait for review | expected without `CODE_RUNNER_URL`; with it, check the token and that the service answers |
| Receipt checks always "waiting for the relay" | the relay is not running, or `ACADEMY_URL` / `RECEIPT_RELAY_TOKEN` differ between the relay and Vercel |
| "Pay online" does not appear | `CHAPA_SECRET_KEY` missing, the setting is off, or the course currency is not accepted |
| Chapa payments stay "waiting" | the webhook secret or URL in Chapa does not match; students' return page and the daily job still verify |
