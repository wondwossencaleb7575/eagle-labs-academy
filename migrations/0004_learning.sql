-- Eagle Labs Academy, Phase 2: the learning platform.
--
-- Content belongs to the COURSE and is shared by every cohort (intake): modules, lessons, resources, assignments,
-- exercises. Time belongs to the COHORT: class sessions, attendance, assignment due dates.
-- A student's learning record hangs off their ENROLLMENT, and only enrollments with status 'active' or 'completed'
-- give access to course content (checked by the application on every request).
--
-- Composite foreign keys make mismatches impossible at the database level, e.g. a submission cannot point at an
-- assignment of another course than its enrollment, and attendance cannot be recorded for a student of another cohort.

-- ---------------------------------------------------------------------------------------------------------------
-- Keys used by the composite foreign keys below
-- ---------------------------------------------------------------------------------------------------------------
alter table academy.course_modules add constraint course_modules_id_course_key unique (id, course_id);
alter table academy.enrollments add constraint enrollments_id_course_key unique (id, course_id);
alter table academy.enrollments add constraint enrollments_id_cohort_key unique (id, cohort_id);

-- Modules gain a draft/published state. Existing (Phase 1) modules stay published: they already show on course pages.
alter table academy.course_modules add column status text not null default 'published' check (status in ('draft', 'published'));
alter table academy.course_modules alter column status set default 'draft';

-- ---------------------------------------------------------------------------------------------------------------
-- Lessons and progress
-- ---------------------------------------------------------------------------------------------------------------
create table academy.lessons (
  id               uuid primary key default gen_random_uuid(),
  course_id        uuid not null,
  module_id        uuid not null,
  position         integer not null default 0,
  kind             text not null default 'text' check (kind in ('text', 'video', 'resource', 'embed', 'exercise', 'assignment')),
  title_en         text not null check (length(btrim(title_en)) between 1 and 160),
  title_am         text check (title_am is null or length(title_am) <= 160),
  summary_en       text check (summary_en is null or length(summary_en) <= 600),
  summary_am       text check (summary_am is null or length(summary_am) <= 600),
  body_en          text check (body_en is null or length(body_en) <= 60000),
  body_am          text check (body_am is null or length(body_am) <= 60000),
  objectives_en    jsonb not null default '[]' check (jsonb_typeof(objectives_en) = 'array'),
  objectives_am    jsonb not null default '[]' check (jsonb_typeof(objectives_am) = 'array'),
  video_url        text check (video_url is null or video_url ~ '^https://'),
  embed_url        text check (embed_url is null or embed_url ~ '^https://'),
  duration_minutes smallint check (duration_minutes is null or duration_minutes between 1 and 600),
  status           text not null default 'draft' check (status in ('draft', 'published')),
  published_at     timestamptz,
  created_by       uuid references academy.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  foreign key (module_id, course_id) references academy.course_modules (id, course_id) on delete cascade,
  unique (id, course_id)
);
create index lessons_module_idx on academy.lessons (module_id, position);
create index lessons_course_idx on academy.lessons (course_id, status);

-- One row per student per completed lesson: duplicates are impossible. Opening a lesson never creates this row.
create table academy.lesson_progress (
  enrollment_id uuid not null,
  lesson_id     uuid not null,
  course_id     uuid not null,
  completed_at  timestamptz not null default now(),
  primary key (enrollment_id, lesson_id),
  foreign key (enrollment_id, course_id) references academy.enrollments (id, course_id) on delete cascade,
  foreign key (lesson_id, course_id) references academy.lessons (id, course_id) on delete cascade
);
create index lesson_progress_lesson_idx on academy.lesson_progress (lesson_id);

-- "Recently accessed" only. Never used to decide completion.
create table academy.lesson_views (
  enrollment_id  uuid not null references academy.enrollments (id) on delete cascade,
  lesson_id      uuid not null references academy.lessons (id) on delete cascade,
  last_viewed_at timestamptz not null default now(),
  view_count     integer not null default 1,
  primary key (enrollment_id, lesson_id)
);
create index lesson_views_recent_idx on academy.lesson_views (enrollment_id, last_viewed_at desc);

-- ---------------------------------------------------------------------------------------------------------------
-- Assignments, submissions and grades
-- ---------------------------------------------------------------------------------------------------------------
create table academy.assignments (
  id                 uuid primary key default gen_random_uuid(),
  course_id          uuid not null references academy.courses (id) on delete cascade,
  lesson_id          uuid references academy.lessons (id) on delete set null,
  title_en           text not null check (length(btrim(title_en)) between 1 and 160),
  title_am           text check (title_am is null or length(title_am) <= 160),
  description_en     text check (description_en is null or length(description_en) <= 4000),
  description_am     text check (description_am is null or length(description_am) <= 4000),
  instructions_en    text check (instructions_en is null or length(instructions_en) <= 20000),
  instructions_am    text check (instructions_am is null or length(instructions_am) <= 20000),
  submission_type    text not null default 'text' check (submission_type in ('text', 'file', 'code', 'project', 'mixed')),
  max_score          numeric(6,2) not null default 100 check (max_score > 0 and max_score <= 1000),
  allowed_extensions text[] not null default '{}',
  max_files          smallint not null default 1 check (max_files between 0 and 10),
  max_file_mb        smallint not null default 4 check (max_file_mb between 1 and 50),
  starter_code       text check (starter_code is null or length(starter_code) <= 20000),
  allow_resubmission boolean not null default true,
  allow_late         boolean not null default true,
  status             text not null default 'draft' check (status in ('draft', 'published')),
  published_at       timestamptz,
  created_by         uuid references academy.users (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (id, course_id)
);
create index assignments_course_idx on academy.assignments (course_id, status);
create index assignments_lesson_idx on academy.assignments (lesson_id);

-- Due dates are per cohort, because each intake runs on its own calendar.
create table academy.assignment_deadlines (
  assignment_id uuid not null references academy.assignments (id) on delete cascade,
  cohort_id     uuid not null references academy.cohorts (id) on delete cascade,
  due_at        timestamptz not null,
  primary key (assignment_id, cohort_id)
);
create index assignment_deadlines_due_idx on academy.assignment_deadlines (cohort_id, due_at);

-- One submission per student per assignment; every (re)submission is kept as a version, never overwritten.
create table academy.submissions (
  id            uuid primary key default gen_random_uuid(),
  assignment_id uuid not null,
  enrollment_id uuid not null,
  course_id     uuid not null,
  user_id       uuid not null references academy.users (id) on delete cascade,
  status        text not null default 'submitted' check (status in ('submitted', 'under_review', 'graded', 'revision_requested')),
  version       integer not null default 1 check (version >= 1),
  text_body     text check (text_body is null or length(text_body) <= 50000),
  code_body     text check (code_body is null or length(code_body) <= 50000),
  link_url      text check (link_url is null or link_url ~ '^https://'),
  submitted_at  timestamptz not null default now(),
  is_late       boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (assignment_id, enrollment_id),
  foreign key (assignment_id, course_id) references academy.assignments (id, course_id) on delete cascade,
  foreign key (enrollment_id, course_id) references academy.enrollments (id, course_id) on delete cascade
);
create index submissions_status_idx on academy.submissions (status, submitted_at);
create index submissions_user_idx on academy.submissions (user_id);

create table academy.submission_versions (
  id            bigint generated always as identity primary key,
  submission_id uuid not null references academy.submissions (id) on delete cascade,
  version       integer not null,
  text_body     text,
  code_body     text,
  link_url      text,
  submitted_at  timestamptz not null default now(),
  is_late       boolean not null default false,
  unique (submission_id, version)
);

create table academy.submission_files (
  id             uuid primary key default gen_random_uuid(),
  submission_id  uuid not null references academy.submissions (id) on delete cascade,
  version        integer not null,
  storage_path   text not null unique,
  original_name  text not null check (length(original_name) between 1 and 200),
  mime_type      text not null,
  size_bytes     bigint not null check (size_bytes between 1 and 52428800),
  created_at     timestamptz not null default now()
);
create index submission_files_submission_idx on academy.submission_files (submission_id, version);

create table academy.grades (
  submission_id uuid primary key references academy.submissions (id) on delete cascade,
  version       integer not null,
  score         numeric(6,2) check (score is null or score >= 0),
  feedback      text check (feedback is null or length(feedback) <= 10000),
  graded_by     uuid references academy.users (id) on delete set null,
  graded_at     timestamptz not null default now()
);

-- Append-only record of every grading decision (score, feedback, revision request).
create table academy.grade_history (
  id            bigint generated always as identity primary key,
  submission_id uuid not null references academy.submissions (id) on delete cascade,
  version       integer not null,
  action        text not null check (action in ('graded', 'regraded', 'revision_requested', 'under_review')),
  score         numeric(6,2),
  feedback      text,
  actor_id      uuid references academy.users (id) on delete set null,
  created_at    timestamptz not null default now()
);
create index grade_history_submission_idx on academy.grade_history (submission_id, id);

-- ---------------------------------------------------------------------------------------------------------------
-- Exercises (quizzes and code challenges)
-- ---------------------------------------------------------------------------------------------------------------
create table academy.exercises (
  id              uuid primary key default gen_random_uuid(),
  course_id       uuid not null references academy.courses (id) on delete cascade,
  lesson_id       uuid references academy.lessons (id) on delete set null,
  title_en        text not null check (length(btrim(title_en)) between 1 and 160),
  title_am        text check (title_am is null or length(title_am) <= 160),
  instructions_en text check (instructions_en is null or length(instructions_en) <= 8000),
  instructions_am text check (instructions_am is null or length(instructions_am) <= 8000),
  mode            text not null default 'practice' check (mode in ('practice', 'assessment')),
  difficulty      text check (difficulty is null or difficulty in ('easy', 'medium', 'hard')),
  max_attempts    smallint check (max_attempts is null or max_attempts between 1 and 100),
  reveal_answers  text not null default 'after_each_attempt' check (reveal_answers in ('after_each_attempt', 'after_final_attempt', 'never')),
  status          text not null default 'draft' check (status in ('draft', 'published')),
  published_at    timestamptz,
  created_by      uuid references academy.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (id, course_id)
);
create index exercises_course_idx on academy.exercises (course_id, status);
create index exercises_lesson_idx on academy.exercises (lesson_id);

-- options: what the student sees. answer: the key, NEVER sent to the browser before answers may be revealed.
--   single_choice / multiple_choice: options [{id, text}], answer {"correct": [ids]}
--   true_false: answer {"correct": true|false}
--   short_answer: answer {"accepted": ["..."]}  (empty list = always reviewed by a person)
--   matching: options {"left": [{id,text}], "right": [{id,text}]}, answer {"pairs": {leftId: rightId}}
--   ordering: options [{id, text}] (shown shuffled), answer {"order": [ids]}
--   code: options {"language": "python", "starter_code", "hints": [], "tests": [{name, stdin, expected, hidden}]}
create table academy.exercise_questions (
  id             uuid primary key default gen_random_uuid(),
  exercise_id    uuid not null references academy.exercises (id) on delete cascade,
  position       integer not null default 0,
  type           text not null check (type in ('single_choice', 'multiple_choice', 'true_false', 'short_answer', 'matching', 'ordering', 'code')),
  prompt_en      text not null check (length(btrim(prompt_en)) between 1 and 8000),
  prompt_am      text check (prompt_am is null or length(prompt_am) <= 8000),
  options        jsonb not null default '[]',
  answer         jsonb not null default '{}',
  explanation_en text check (explanation_en is null or length(explanation_en) <= 4000),
  explanation_am text check (explanation_am is null or length(explanation_am) <= 4000),
  points         numeric(6,2) not null default 1 check (points > 0 and points <= 1000),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index exercise_questions_exercise_idx on academy.exercise_questions (exercise_id, position);

create table academy.exercise_attempts (
  id            uuid primary key default gen_random_uuid(),
  exercise_id   uuid not null,
  enrollment_id uuid not null,
  course_id     uuid not null,
  user_id       uuid not null references academy.users (id) on delete cascade,
  attempt_no    integer not null check (attempt_no >= 1),
  answers       jsonb not null default '{}',
  results       jsonb not null default '{}',
  score         numeric(8,2),
  max_score     numeric(8,2),
  status        text not null default 'graded' check (status in ('graded', 'needs_review', 'reviewed')),
  feedback      text check (feedback is null or length(feedback) <= 10000),
  reviewed_by   uuid references academy.users (id) on delete set null,
  reviewed_at   timestamptz,
  submitted_at  timestamptz not null default now(),
  unique (exercise_id, enrollment_id, attempt_no),
  foreign key (exercise_id, course_id) references academy.exercises (id, course_id) on delete cascade,
  foreign key (enrollment_id, course_id) references academy.enrollments (id, course_id) on delete cascade
);
create index exercise_attempts_review_idx on academy.exercise_attempts (status, submitted_at);
create index exercise_attempts_user_idx on academy.exercise_attempts (user_id);

-- ---------------------------------------------------------------------------------------------------------------
-- Live classes and attendance
-- ---------------------------------------------------------------------------------------------------------------
create table academy.class_sessions (
  id                 uuid primary key default gen_random_uuid(),
  cohort_id          uuid not null references academy.cohorts (id) on delete cascade,
  title              text check (title is null or length(title) <= 160),
  description        text check (description is null or length(description) <= 4000),
  starts_at          timestamptz not null,
  ends_at            timestamptz not null,
  status             text not null default 'scheduled' check (status in ('scheduled', 'in_progress', 'completed', 'cancelled', 'rescheduled')),
  meeting_url        text check (meeting_url is null or meeting_url ~ '^https://'),
  location           text check (location is null or length(location) <= 200),
  previous_starts_at timestamptz,
  cancel_reason      text check (cancel_reason is null or length(cancel_reason) <= 1000),
  created_by         uuid references academy.users (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  check (ends_at > starts_at),
  unique (id, cohort_id)
);
create unique index class_sessions_one_per_start on academy.class_sessions (cohort_id, starts_at) where status <> 'cancelled';
create index class_sessions_upcoming_idx on academy.class_sessions (starts_at);

create table academy.attendance (
  session_id    uuid not null,
  enrollment_id uuid not null,
  cohort_id     uuid not null,
  status        text not null check (status in ('present', 'absent', 'late', 'excused')),
  note          text check (note is null or length(note) <= 500),
  marked_by     uuid references academy.users (id) on delete set null,
  marked_at     timestamptz not null default now(),
  primary key (session_id, enrollment_id),
  foreign key (session_id, cohort_id) references academy.class_sessions (id, cohort_id) on delete cascade,
  foreign key (enrollment_id, cohort_id) references academy.enrollments (id, cohort_id) on delete cascade
);
create index attendance_enrollment_idx on academy.attendance (enrollment_id);

create table academy.attendance_history (
  id            bigint generated always as identity primary key,
  session_id    uuid not null references academy.class_sessions (id) on delete cascade,
  enrollment_id uuid not null references academy.enrollments (id) on delete cascade,
  old_status    text,
  new_status    text not null,
  note          text,
  actor_id      uuid references academy.users (id) on delete set null,
  created_at    timestamptz not null default now()
);
create index attendance_history_session_idx on academy.attendance_history (session_id, enrollment_id, id);

-- ---------------------------------------------------------------------------------------------------------------
-- Resources: the Phase 1 "materials" table becomes the single resource system (files, links, videos, recordings),
-- attachable to a course, module, lesson, class session or assignment.
-- ---------------------------------------------------------------------------------------------------------------
alter table academy.materials alter column storage_bucket drop not null;
alter table academy.materials alter column storage_path drop not null;
alter table academy.materials alter column mime_type drop not null;
alter table academy.materials alter column size_bytes drop not null;
alter table academy.materials
  add column module_id     uuid references academy.course_modules (id) on delete cascade,
  add column lesson_id     uuid references academy.lessons (id) on delete cascade,
  add column session_id    uuid references academy.class_sessions (id) on delete cascade,
  add column assignment_id uuid references academy.assignments (id) on delete cascade,
  add column kind          text not null default 'file' check (kind in ('file', 'link', 'video', 'recording')),
  add column url           text check (url is null or url ~ '^https://'),
  add column original_name text check (original_name is null or length(original_name) <= 200),
  add column description   text check (description is null or length(description) <= 1000),
  add column position      integer not null default 0,
  add column status        text not null default 'published' check (status in ('draft', 'published')),
  add column updated_at    timestamptz not null default now();
alter table academy.materials add constraint materials_file_or_link
  check ((storage_path is not null and storage_bucket is not null and size_bytes is not null) or url is not null);
create index materials_lesson_idx on academy.materials (lesson_id);
create index materials_session_idx on academy.materials (session_id);
create index materials_assignment_idx on academy.materials (assignment_id);
create trigger materials_touch before update on academy.materials for each row execute function academy.touch_updated_at();

-- ---------------------------------------------------------------------------------------------------------------
-- Announcements (Phase 1 table) and notifications
-- ---------------------------------------------------------------------------------------------------------------
create index announcements_course_idx on academy.announcements (course_id, published_at desc);
create index announcements_cohort_idx on academy.announcements (cohort_id, published_at desc);

create table academy.notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references academy.users (id) on delete cascade,
  kind       text not null check (length(kind) <= 60),
  title      text not null check (length(title) between 1 and 300),
  body       text check (body is null or length(body) <= 2000),
  link       text check (link is null or (link ~ '^/' and link !~ '^//')),
  read_at    timestamptz,
  emailed_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_user_idx on academy.notifications (user_id, created_at desc);
create index notifications_unread_idx on academy.notifications (user_id) where read_at is null;
-- A daily reminder is sent at most once per student, assignment and cohort.
create table academy.deadline_reminders (
  assignment_id uuid not null references academy.assignments (id) on delete cascade,
  enrollment_id uuid not null references academy.enrollments (id) on delete cascade,
  sent_at       timestamptz not null default now(),
  primary key (assignment_id, enrollment_id)
);

-- updated_at triggers for the new tables
do $$
declare t text;
begin
  foreach t in array array['lessons', 'assignments', 'submissions', 'exercises', 'exercise_questions', 'class_sessions'] loop
    execute format('create trigger %I before update on academy.%I for each row execute function academy.touch_updated_at()', t || '_touch', t);
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Privileges (least privilege for academy_app) and Row Level Security
-- ---------------------------------------------------------------------------------------------------------------
grant select, insert, update, delete on academy.course_modules       to academy_app;
grant select, insert, update, delete on academy.lessons              to academy_app;
grant select, insert, delete         on academy.lesson_progress      to academy_app;
grant select, insert, update         on academy.lesson_views         to academy_app;
grant select, insert, update, delete on academy.assignments          to academy_app;
grant select, insert, update, delete on academy.assignment_deadlines to academy_app;
grant select, insert, update         on academy.submissions          to academy_app; -- student work is never deleted by the app
grant select, insert                 on academy.submission_versions  to academy_app; -- append-only
grant select, insert                 on academy.submission_files     to academy_app; -- append-only
grant select, insert, update         on academy.grades               to academy_app;
grant select, insert                 on academy.grade_history        to academy_app; -- append-only
grant select, insert, update, delete on academy.exercises            to academy_app;
grant select, insert, update, delete on academy.exercise_questions   to academy_app;
grant select, insert, update         on academy.exercise_attempts    to academy_app;
grant select, insert, update         on academy.class_sessions       to academy_app;
grant select, insert, update         on academy.attendance           to academy_app;
grant select, insert                 on academy.attendance_history   to academy_app; -- append-only
grant select, insert, update, delete on academy.materials            to academy_app;
grant select, insert, update, delete on academy.announcements        to academy_app;
grant select, insert, update, delete on academy.notifications        to academy_app;
grant select, insert                 on academy.deadline_reminders   to academy_app;
grant select, insert                 on academy.payments             to academy_app; -- manual payment records when an admin activates an enrollment
grant usage on all sequences in schema academy to academy_app;

do $$
declare t text; r text;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'academy' and c.relkind = 'r' and not c.relrowsecurity order by 1
  loop
    execute format('alter table academy.%I enable row level security', t);
    execute format('alter table academy.%I force row level security', t);
    execute format('create policy academy_app_only on academy.%I for all to academy_app using (true) with check (true)', t);
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema academy from %I', r);
      execute format('revoke all on all sequences in schema academy from %I', r);
    end if;
  end loop;
end $$;

-- Self-check, as in 0002.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'academy' and c.relkind = 'r' and not c.relrowsecurity;
  if bad is not null then raise exception 'Row Level Security is not enabled on: %', bad; end if;
  select string_agg(distinct table_name || ' -> ' || grantee, ', ') into bad from information_schema.role_table_grants
   where table_schema = 'academy' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC');
  if bad is not null then raise exception 'API roles still hold table privileges: %', bad; end if;
end $$;

insert into academy.schema_migrations (version, name) values ('0004', 'learning');
