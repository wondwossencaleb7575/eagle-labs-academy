# Phase 1 completion report

## Features implemented

**Public website** (English and Amharic, every page)
* Homepage: navigation, hero, academy introduction, facts computed from the live catalog, featured courses, why
  learn with us, methodology (Learn, Practise, Build, Launch), practical benefits, instructor introductions (from
  published instructor profiles), the student journey, FAQ, final call to action, footer.
* About, Course catalog (search, category, format and language filters), course pages (overview, objectives,
  curriculum, prerequisites, intakes with schedule and seats, instructors, prices, course FAQs, apply), FAQ,
  Contact (working form stored in the database, staff notified by email, spam honeypot), Privacy policy, Terms,
  sign-in, registration, password reset, 404/403/500 pages.

**Accounts**: student registration (students only; roles granted by admins), sign-in, sign-out, email verification,
password reset, password change, profile, sessions, protected routes, three roles with server-side checks.

**Course and cohort management** (admin): create, edit, publish, unpublish, archive courses; bilingual content;
curriculum; categories; pricing (monthly and full-course plans); instructors per course; cohorts with dates,
weekly schedule, capacity, location, languages, delivery mode, application deadline and open/closed status;
instructors per cohort.

**Enrollment**: application form (intake, price option, language, motivation, experience, laptop), duplicate
prevention (code and database), capacity enforcement under concurrency, closed / full / past-deadline handling,
admin review (approve, decline, ask for information, cancel, internal notes), student replies and withdrawal,
full status history, email notifications in the student's language.

**Dashboards**: student (applications and status, verification reminder, account); instructor (assigned courses,
cohorts, schedules, approved-student rosters, own profile); administration (live overview figures, users with search,
filters, details, suspension and role management, courses, categories, cohorts, applications, FAQs, legal pages,
contact messages, audit log).

## Initial programs (editable in the admin)

| Course | Format | Schedule | Duration | Languages | Price |
|---|---|---|---|---|---|
| Python Programming | Live online | Mon, Wed, Fri | 4 weeks, 12 sessions | English, Amharic | 1,000 ETB / month |
| AI Mastery | In person | Mon, Wed, Fri | 8 weeks, 24 sessions | English, Amharic | 1,000 ETB / month, or 1,500 ETB for the full 2 months |
| VIP Web Development | Hybrid | Tue, Thu, Sat | to be set | English, Amharic | 1,000 ETB / month |

No cohorts are created: intake dates, capacity and location must be entered by an administrator.

## Tests (all executed, all passing)

* `npm test`: **45 passed, 0 failed** (auth, authorisation, courses and cohorts, enrollment workflow, i18n), run
  three times in a row without failures.
* `npm run test:ui`: **11 passed, 0 failed**: 40+ pages at 375, 820 and 1440 px with no sideways scrolling, no
  console or CSP errors, one `<h1>` per page and alt text on images; keyboard checks.
* Production-mode check: refuses to start without a strong `APP_SECRET`; `__Host-` + `Secure` cookies; HSTS.

Environment: Node 22, PostgreSQL 16 locally, with Supabase's `anon` / `authenticated` / `service_role` roles
recreated so the security migration ran exactly as it will on Supabase.

## Known limitations

* **Not yet run on Vercel or Supabase.** Everything was tested locally against PostgreSQL 16. The first deployment
  should be followed by the checks in `docs/DEPLOYMENT.md` (health endpoint, sign-in, one application end to end).
* **Real email delivery is untested**: tests capture emails in memory. Verify Gmail sending after deployment.
* **Amharic text** (interface and course content) was written without a native-speaker review. Have it reviewed.
* **Legal pages** describe how the platform works but have not been reviewed by a lawyer.
* **VIP Web Development** has no duration or full-course price yet.
* **No instructor profiles are published yet**, so the homepage instructor section stays hidden until one is.
* Course covers and instructor photos are set by link or site path; the upload screen arrives with Phase 2 materials
  (storage design in `docs/ARCHITECTURE.md`).
* Registration tells a visitor when an email address already has an account (usability trade-off).
* Vercel Hobby is for non-commercial use; move to Pro before charging students.

## Recommended next steps (Phase 2, on approval)

1. Lessons under `course_modules`, with completion tracking per active enrollment.
2. Materials upload to private Supabase Storage with signed downloads (table already in place).
3. Assignments, submissions and grading; instructor teaching tools (attendance, roster actions).
4. Announcements UI for cohorts (table already in place) and in-app notifications.
5. The `active` enrollment state: until Phase 3 payments exist, a manual "payment received" action for admins
   (recorded in `payments` with method `manual`) is the safest way to grant access.
