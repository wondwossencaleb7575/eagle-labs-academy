# Eagle Labs Academy

**Build. Solve. Launch.**

The website and course platform of Eagle Labs Academy, the education division of Eagle Labs: a public site with a
database-driven course catalog, student accounts and enrollment applications, an instructor area and an
administration dashboard, plus the learning platform: courses with modules and lessons, progress tracking,
assignments with versioned submissions and grading, auto-graded exercises, an in-browser Python playground, live
class sessions with attendance, resources, announcements and notifications, and the business layer: verified
payments with receipts and refunds, Telebirr/CBE receipt checks, Chapa online payments, certificates with public
verification, analytics and reports, branded email with a delivery log, and platform settings. English and Amharic.

All three phases are built: **Foundation**, **Learning platform** and **Business, automation and scale**.

## Stack

| Part | Choice |
|---|---|
| Server | Node.js 22, Express 5, server-rendered EJS pages (works without JavaScript; small progressive-enhancement script) |
| Database | PostgreSQL on Supabase, private `academy` schema, plain SQL migrations |
| Hosting | Vercel (serverless function `api/index.js` + static files from `public/`); also runs as a normal Node server |
| Email | SMTP via Nodemailer (Gmail with an App Password by default) |
| Tests | `node:test` against a real PostgreSQL; Playwright + Chromium for the browser checks |

Runtime dependencies: `express`, `ejs`, `pg`, `nodemailer`, `busboy` (file uploads), `pdfkit` (receipts and certificates),
`qrcode` (certificate QR codes). The code editor (CodeMirror 6) is
bundled into `public/js/editor.bundle.js` at development time (`npm run build:editor`); Python for the playground
(Pyodide) is served from `public/pyodide`.

## Quick start (local)

```bash
cp .env.example .env              # then fill in DATABASE_URL and APP_SECRET
npm install
MIGRATION_DATABASE_URL=postgresql://postgres@localhost/academy_dev npm run migrate
psql -c "alter role academy_app with password 'dev-app-password'"   # once
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password-1' npm run create-admin
npm run dev                       # http://localhost:3000
```

Without email settings, development prints verification and reset links to the console.

## Commands

| Command | What it does |
|---|---|
| `npm start` / `npm run dev` | Run the server (dev restarts on file changes) |
| `npm run migrate` | Apply `migrations/*.sql` (needs `MIGRATION_DATABASE_URL`, a privileged role) |
| `npm run create-admin` | Create the first administrator, or give an existing account the admin role |
| `npm test` | 113 workflow, security, learning, payment, certificate, analytics, email and translation tests against a throw-away database |
| `npm run test:ui` | 23 browser tests: every page at phone, tablet and desktop widths, and the Python playground |
| `npm run check-payment` | Check a Telebirr/CBE payment against the official receipt (run in Ethiopia) |
| `npm run receipt-relay` | Receipt relay for the website (run on a computer in Ethiopia) |
| `scripts/backup.sh` | Encrypted database backup (see docs/OPERATIONS.md) |
| `npm run build:editor` | Rebuild the code-editor bundle after changing `client/editor.js` |

## Documentation

* [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it is built, the data model and the decisions behind it
* [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): Supabase + Vercel, step by step
* [docs/TESTING.md](docs/TESTING.md): running the tests
* [docs/PHASE1_REPORT.md](docs/PHASE1_REPORT.md): what Phase 1 delivers, test results and known limitations
* [docs/PHASE2_REPORT.md](docs/PHASE2_REPORT.md): the learning platform, test results, security and known limitations
* [docs/OPERATIONS.md](docs/OPERATIONS.md): running the academy: payments, refunds, certificates, relay, email, backups, incidents
* [docs/RECEIPT_CHECKER.md](docs/RECEIPT_CHECKER.md): how Telebirr/CBE receipts are checked
* [docs/PHASE3_REPORT.md](docs/PHASE3_REPORT.md): business operations, test results, security and known limitations

## Layout

```
api/index.js            Vercel entry point          server.js        local Node entry point
src/app.js              Express app: security, locales, routing, errors
src/routes/             public, auth, student, teach (instructor), admin
src/services/           business logic and all SQL (courses, cohorts, enrollments, users, auth, content, ...)
src/middleware/         security headers + CSRF, authentication/authorisation, flash messages
src/lib/                validation, crypto, cookies, errors       src/i18n.js   language helpers
views/                  EJS layouts, partials and pages             locales/      en.json, am.json
public/                 CSS design system, JS, fonts, images        migrations/   SQL, applied in order
scripts/                migrate, create-admin                       tests/        node:test + Playwright
```
