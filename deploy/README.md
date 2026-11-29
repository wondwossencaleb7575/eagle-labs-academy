# Test deployment: Supabase + Vercel (no terminal needed)

About 15 minutes. You need a GitHub, a Supabase and a Vercel account. Passwords and keys go only into the Supabase and
Vercel dashboards: never into chat, email or the repository.

## A. Database (Supabase)

1. supabase.com > **New project**. Name: `eagle-labs-academy`. **Region: Central EU (Frankfurt)** (the website runs in
   Frankfurt too, see `vercel.json`). Choose a strong database password and keep it in your password manager.
2. Left menu > **SQL Editor** > **New query**. Open [`1-database-setup.sql`](1-database-setup.sql) on GitHub, click
   *Raw*, copy everything, paste, press **Run**. Expect "Success. No rows returned".
3. New query: paste [`2-app-password.sql`](2-app-password.sql), replace `REPLACE_WITH_A_LONG_RANDOM_PASSWORD` with a new
   long random password (letters and digits only), **Run**. Keep this *app password*; do not save the query.
4. Top bar > **Connect** > **Transaction pooler**. Copy the URI. It looks like
   `postgresql://postgres.abcdefgh:[YOUR-PASSWORD]@aws-0-eu-central-1.pooler.supabase.com:6543/postgres`.
   Change it to use the app role: replace `postgres.abcdefgh` with `academy_app.abcdefgh` (same project ref) and
   `[YOUR-PASSWORD]` with the **app password** from step 3. This is your `DATABASE_URL`.

## B. Website (Vercel)

1. vercel.com > **Add New** > **Project** > import the GitHub repository `eagle-labs-academy` (allow Vercel to access it).
   Framework preset: **Other**. Leave build settings as they are.
2. **Environment Variables** (all of them, before the first deploy):

| Name | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | the URI from A.4 |
| `DATABASE_SSL` | `no-verify` (fine for testing; see DEPLOYMENT.md for `verify`) |
| `APP_SECRET` | 64 random letters and digits (password manager > generate) |
| `CRON_SECRET` | another 40+ random letters and digits |
| `APP_URL` | leave out for now (step 4) |

3. **Deploy**. When it finishes, open `https://<your-project>.vercel.app/api/health`. It must show `{"ok":true}`.
   If it shows `{"ok":false}`, the `DATABASE_URL` is wrong (user must be `academy_app.<ref>`, port `6543`).
4. Settings > Environment Variables > add `APP_URL` = `https://<your-project>.vercel.app` (no trailing slash).
   Deployments > the latest one > **Redeploy**.

## C. Your admin account

1. On the site: **Register** with your own email.
2. Supabase > SQL Editor: paste [`3-make-admin.sql`](3-make-admin.sql), put your email in the 3 places, **Run**.
   The last line must show your email with `admin`.
3. Sign out and in again on the site. You now have the Admin menu.

## D. What to try

* Admin > Settings: academy details. Admin > Settings > Payments > Payment methods: add a test method.
* Register a second (student) account in a private window, apply to a cohort, approve it as admin, report a payment
  as the student, approve it as admin, download the receipt, issue a certificate, verify it at `/en/verify`.

Without email settings, emails are logged as *skipped* (Admin > Email log) and students can apply without verifying
their email. File uploads (payment screenshots, lesson files) are switched off until Supabase Storage is configured
(DEPLOYMENT.md, section 6). The free Vercel plan is fine for this test; use Pro before taking real payments.
