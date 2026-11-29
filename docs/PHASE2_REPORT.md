# Phase 2 report: the learning platform

Branch `phase-2` (on top of Phase 1 on `main`). Nothing from Phase 3 (online payments, certificates) has been built.

## What was built

**Students**
* Dashboard: "pick up where you left off", lessons/assignments/attempts this week, upcoming classes, to-do list with
  deadlines, recent feedback, announcements, progress per course.
* My courses and a course home: curriculum with per-module progress, next lesson, assignments, exercises, upcoming
  classes, announcements, resources.
* Lesson player: formatted text (safe Markdown), YouTube/Vimeo/Google Drive/Docs embeds, objectives, files and links,
  linked exercises and assignments, previous/next, explicit "mark as complete" (and undo).
* Assignments: instructions, per-cohort deadline, text / code / file answers (several files, type and size checked),
  resubmission while allowed, version history, feedback and grade, revision requests.
* Exercises: single and multiple choice, true/false, short answer, matching, ordering and Python code questions;
  attempt limits; results; answers revealed according to the exercise setting.
* Python playground: a code editor with Python 3 running in the browser (Pyodide), input() support, self-check tests.
* Live classes: schedule with meeting links and locations, cancelled and rescheduled sessions, own attendance record.
* Resource library, notification centre (bell with unread count), Amharic throughout.

**Instructors**
* Teaching overview, weekly schedule, cohort hub (sessions, students with progress, attendance summary).
* Content builder: modules → lessons → resources, drafts and publishing, reordering, preview as student.
* Assignment and exercise editors (question editor shows only the fields for the chosen type), per-cohort deadlines.
* Submissions queue and review (grade, request revision, mark under review), exercise attempts needing review.
* Class sessions: generate from the cohort timetable, add, edit/reschedule, start, complete, cancel (students are
  notified), attendance (present/absent/late/excused with notes; every change kept), session files and recordings.
* Announcements to a cohort or a course; per-student record (progress, work, attempts, attendance).

**Administrators**
* Everything instructors can do, on every course and cohort; announcements to everyone.
* **Activate enrollment** after payment, with an optional manual payment record (amount, method, reference, months)
  and an email with the course link; complete and cancel enrollments.
* Learning oversight page (filter by course): learners, lesson completions, submissions and attempts waiting for review
  (with late work flagged), upcoming classes, sessions held and attendance rate per cohort, links to the builder.

## Database changes (`migrations/0004_learning.sql`)

New tables: `lessons`, `lesson_progress`, `lesson_views`, `assignments`, `assignment_deadlines`, `submissions`,
`submission_versions`, `submission_files`, `grades`, `grade_history`, `exercises`, `exercise_questions`,
`exercise_attempts`, `class_sessions`, `attendance`, `attendance_history`, `notifications`, `deadline_reminders`.
`course_modules` gained a draft/published status; `materials` was extended to attach files, links, videos and
recordings to a course, module, lesson, assignment or session. Composite foreign keys make cross-course or
cross-cohort records impossible (for example, progress against another course's lesson, or attendance for a student
of another cohort). Like every table, all new tables are reachable only by the `academy_app` role, with row-level
security on and Supabase's public API roles locked out; the migration checks this itself.

Apply it with `npm run migrate` from your computer **before** deploying this code.

## Main routes

| Area | Routes |
|---|---|
| Student | `/learn`, `/learn/:course`, `.../lessons/:id` (+ `/complete`, `/incomplete`), `.../assignments/:id` (+ `/submit`), `.../exercises/:id` (+ `/attempt`), `.../classes`, `.../resources`, `/playground`, `/notifications` |
| Files | `/files/:id`, `/submission-files/:id` (permission checked on every download) |
| Instructor | `/teach`, `/teach/schedule`, `/teach/cohorts/:id`, `/teach/sessions/:id`, `/teach/courses/:id` (builder), `/teach/lessons/:id`, `/teach/assignments/:id`, `/teach/exercises/:id`, `/teach/submissions/:id`, `/teach/attempts/:id`, `/teach/announcements` |
| Admin | `/admin/learning`; activation on `/admin/applications/:id` |

All routes exist in English (`/en/...`) and Amharic (`/am/...`).

## Tests actually run

Run on 29 Nov 2026 against PostgreSQL 16 and Chromium (Playwright), in this development container:

| Suite | Result |
|---|---|
| `npm test` (Phase 1 + Phase 2 server tests, 10 files) | **66 passed, 0 failed** |
| `npm run test:ui` (browser tests, 2 files) | **17 passed, 0 failed** |

See [TESTING.md](TESTING.md) for what each file covers. Highlights: every role boundary (students of other cohorts,
instructors of other courses, approved-but-unpaid students, visitors), drafts and staff-only files staying hidden,
file type checking by content, the answer key and hidden tests never reaching the browser, forged scores and
forged browser test results being ignored, attempt limits under concurrent submits, grade bounds and history,
notifications reaching only the right cohort, every page rendering in both languages, and the Python sandbox
running real code while being unable to use the network.

Bugs found and fixed by these tests included: file uploads were rejected by the CSRF check (fixed by parsing uploads
before it), lesson-level resources violated a database constraint, the classes page crashed, the Python worker's
network lockdown was incomplete (fetch, XHR and nested workers were still reachable; now deleted and verified), the
code editor's styles were blocked by the CSP (now allowed through a per-response nonce), teachers could mark
attendance for future classes (now opens 30 minutes before start), and several layout issues on phones.

## Security summary

* Access is decided on the server for every request (`src/services/access.js`); hidden things answer 404.
* No student code runs on the application server. Practice runs in the student's browser in a locked-down worker;
  grading uses an external isolated runner if configured, otherwise an instructor reviews.
* Grades, scores, statuses, deadlines and lateness are computed on the server; nothing from the browser is trusted.
* Files: private storage, content-based type checks, random storage keys, downloads only through the site with
  `nosniff` and a sandbox CSP; HTML and code are delivered as plain text. The Supabase service-role key stays on the
  server.
* CSRF tokens on every form including uploads; strict CSP (no inline scripts or style attributes); escaped output
  everywhere; Markdown is escaped before formatting; only four video/document hosts can be embedded.
* Audit log entries for content publishing, grading, reviews, attendance, sessions, announcements and activation.

## Known limitations (honest list)

* **Not yet tested against the real services**: Supabase Storage (the REST integration is written; tests use the
  local driver), a real Judge0 service (tests use a fake that speaks its API), real email delivery, and a Vercel
  deployment of this branch. Each needs your accounts; DEPLOYMENT.md section 6 explains the setup, and I recommend
  one end-to-end check after you configure them.
* Vercel limits a request to 4.5 MB, so uploads are capped at 4 MB there; large files and recordings should be links.
* The first run of the Python playground downloads about 13 MB (cached afterwards). Slow connections and low-end
  phones will wait noticeably the first time.
* Class times are entered and shown in Addis Ababa time.
* Notifications appear on the next page load (no live push); email copies only when email is configured.
* Lessons and modules are reordered with up/down buttons, not drag and drop.
* The four "Week" modules seeded in Phase 1 have no lessons; students do not see empty modules, but instructors should
  fill or delete them.
* The Amharic texts were written by me and need review by a native speaker before launch.

## Recommendations for Phase 3

* Telebirr and Chapa checkout writing to the existing `payments` table (unique provider references already prevent
  double recording), with verified callbacks that activate the enrollment automatically.
* Monthly payment tracking for the 1,000 ETB/month plan (access pauses when unpaid), receipts.
* Certificates on course completion (completion rules can use the progress, grades and attendance now recorded),
  with a public verification page.
* Before that: deploy this branch, configure storage, email and (optionally) Judge0, and run one real course
  end to end with a few students.
