-- Eagle Labs Academy: complete database setup for a NEW Supabase project.
-- Generated from migrations/0001-0005 (do not edit here; regenerate with scripts/build-setup-sql.sh).
-- Paste the whole file into Supabase > SQL Editor > New query, and press Run. It runs in one transaction:
-- either everything is created, or nothing is.
-- Afterwards run deploy/2-app-password.sql.

begin;

-- ============================== 0001_core_schema.sql ==============================
-- Eagle Labs Academy: core schema (Phase 1, with the tables later phases build on).
--
-- Everything lives in the private schema "academy". On Supabase this schema is NOT exposed through the Data API:
-- browsers never talk to the database; the application server is the only client (see 0002_security.sql).
--
-- Conventions
--   * uuid primary keys (gen_random_uuid), so ids in URLs cannot be enumerated.
--   * Statuses are text + CHECK constraints (easier to extend than enum types; a new status is a one-line migration).
--   * Every table has created_at; mutable tables have updated_at, maintained by a trigger.
--   * Emails are stored lower-cased and are unique.
--   * Money is numeric(12,2) with an ISO currency code (ETB by default).

create schema if not exists academy;

create table if not exists academy.schema_migrations (
  version    text primary key,
  name       text not null,
  applied_at timestamptz not null default now()
);

create or replace function academy.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at := now(); return new; end $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------------------------------------------
create table academy.users (
  id                uuid primary key default gen_random_uuid(),
  email             text not null check (email = lower(email) and length(email) between 3 and 254 and position('@' in email) > 1),
  full_name         text not null check (length(btrim(full_name)) between 1 and 120),
  phone             text check (phone is null or length(phone) between 7 and 20),
  password_hash     text not null,
  status            text not null default 'active' check (status in ('active', 'suspended')),
  email_verified_at timestamptz,
  locale            text not null default 'en' check (locale in ('en', 'am')),
  last_login_at     timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index users_email_key on academy.users (email);
create index users_created_idx on academy.users (created_at desc);
create index users_name_idx on academy.users (lower(full_name));

-- A user can hold several roles (an instructor may also take a course). Roles are only ever granted by an administrator,
-- except 'student', which registration grants. The application never reads a role from the request.
create table academy.user_roles (
  user_id    uuid not null references academy.users (id) on delete cascade,
  role       text not null check (role in ('student', 'instructor', 'admin')),
  granted_by uuid references academy.users (id) on delete set null,
  granted_at timestamptz not null default now(),
  primary key (user_id, role)
);
create index user_roles_role_idx on academy.user_roles (role);

-- Sign-in sessions. Only a SHA-256 hash of the cookie token is stored, so a database leak does not leak live sessions.
create table academy.sessions (
  token_hash   text primary key,
  user_id      uuid not null references academy.users (id) on delete cascade,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  last_seen_at timestamptz not null default now()
);
create index sessions_user_idx on academy.sessions (user_id);
create index sessions_expires_idx on academy.sessions (expires_at);

-- One-time tokens for email verification and password reset (hashed, expiring, single use).
create table academy.auth_tokens (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references academy.users (id) on delete cascade,
  purpose    text not null check (purpose in ('verify_email', 'reset_password')),
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at    timestamptz,
  created_at timestamptz not null default now()
);
create index auth_tokens_user_idx on academy.auth_tokens (user_id, purpose);
create index auth_tokens_expires_idx on academy.auth_tokens (expires_at);

-- Fixed-window rate limiting that works on serverless hosts (no shared memory between function instances).
create table academy.rate_limits (
  bucket       text not null,
  window_start timestamptz not null,
  hits         integer not null default 0,
  primary key (bucket, window_start)
);
create index rate_limits_window_idx on academy.rate_limits (window_start);

create table academy.student_profiles (
  user_id         uuid primary key references academy.users (id) on delete cascade,
  city            text check (city is null or length(city) <= 80),
  country         text check (country is null or length(country) <= 80),
  education_level text check (education_level is null or education_level in ('secondary', 'diploma', 'undergraduate', 'graduate', 'other')),
  occupation      text check (occupation is null or length(occupation) <= 120),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table academy.instructor_profiles (
  user_id     uuid primary key references academy.users (id) on delete cascade,
  headline_en text check (headline_en is null or length(headline_en) <= 160),
  headline_am text check (headline_am is null or length(headline_am) <= 160),
  bio_en      text check (bio_en is null or length(bio_en) <= 4000),
  bio_am      text check (bio_am is null or length(bio_am) <= 4000),
  photo_url   text check (photo_url is null or photo_url ~ '^(https://|/)'),
  is_public   boolean not null default false,
  position    integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------------------------
-- Catalog
-- ---------------------------------------------------------------------------------------------------------------
create table academy.course_categories (
  id         uuid primary key default gen_random_uuid(),
  slug       text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 60),
  name_en    text not null check (length(btrim(name_en)) between 1 and 80),
  name_am    text check (name_am is null or length(name_am) <= 80),
  position   integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table academy.courses (
  id                uuid primary key default gen_random_uuid(),
  slug              text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 80),
  category_id       uuid references academy.course_categories (id) on delete set null,
  status            text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  level             text not null default 'beginner' check (level in ('beginner', 'intermediate', 'advanced')),
  delivery_mode     text not null check (delivery_mode in ('online', 'in_person', 'hybrid')),
  duration_weeks    smallint check (duration_weeks is null or duration_weeks between 1 and 104),
  session_count     smallint check (session_count is null or session_count between 1 and 1000),
  schedule_days     smallint[] not null default '{}' check (schedule_days <@ array[1,2,3,4,5,6,7]::smallint[]), -- ISO weekdays, 1 = Monday
  languages         text[] not null default '{en}' check (cardinality(languages) >= 1 and languages <@ array['en','am']),
  cover_image_url   text check (cover_image_url is null or cover_image_url ~ '^(https://|/)'),
  currency          char(3) not null default 'ETB',
  is_featured       boolean not null default false,
  position          integer not null default 0,
  published_at      timestamptz,
  archived_at       timestamptz,
  created_by        uuid references academy.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index courses_status_idx on academy.courses (status, position);
create index courses_category_idx on academy.courses (category_id);

-- Localized course content. The English row is required by the application; Amharic falls back to English field by field.
create table academy.course_translations (
  course_id     uuid not null references academy.courses (id) on delete cascade,
  locale        text not null check (locale in ('en', 'am')),
  title         text not null check (length(btrim(title)) between 1 and 140),
  subtitle      text check (subtitle is null or length(subtitle) <= 240),
  summary       text check (summary is null or length(summary) <= 600),
  description   text check (description is null or length(description) <= 8000),
  audience      text check (audience is null or length(audience) <= 600),
  outcome       text check (outcome is null or length(outcome) <= 1000),
  objectives    jsonb not null default '[]' check (jsonb_typeof(objectives) = 'array'),
  prerequisites jsonb not null default '[]' check (jsonb_typeof(prerequisites) = 'array'),
  updated_at    timestamptz not null default now(),
  primary key (course_id, locale)
);

-- Curriculum outline. Phase 2 lessons will reference these modules.
create table academy.course_modules (
  id          uuid primary key default gen_random_uuid(),
  course_id   uuid not null references academy.courses (id) on delete cascade,
  position    integer not null default 0,
  title_en    text not null check (length(btrim(title_en)) between 1 and 160),
  title_am    text check (title_am is null or length(title_am) <= 160),
  summary_en  text check (summary_en is null or length(summary_en) <= 1000),
  summary_am  text check (summary_am is null or length(summary_am) <= 1000),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index course_modules_course_idx on academy.course_modules (course_id, position);

-- Pricing options per course, e.g. "1000 ETB per month" and "1500 ETB for the full course paid up front".
create table academy.course_price_plans (
  id          uuid primary key default gen_random_uuid(),
  course_id   uuid not null references academy.courses (id) on delete cascade,
  kind        text not null check (kind in ('monthly', 'full_course')),
  amount      numeric(12,2) not null check (amount >= 0),
  currency    char(3) not null default 'ETB',
  months      smallint check (months is null or months between 1 and 24), -- full_course: how many months the one payment covers
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (course_id, kind)
);

create table academy.course_instructors (
  course_id  uuid not null references academy.courses (id) on delete cascade,
  user_id    uuid not null references academy.users (id) on delete cascade,
  role       text not null default 'lead' check (role in ('lead', 'assistant')),
  created_at timestamptz not null default now(),
  primary key (course_id, user_id)
);
create index course_instructors_user_idx on academy.course_instructors (user_id);

-- ---------------------------------------------------------------------------------------------------------------
-- Cohorts (one run of a course) and their weekly schedule
-- ---------------------------------------------------------------------------------------------------------------
create table academy.cohorts (
  id                  uuid primary key default gen_random_uuid(),
  course_id           uuid not null references academy.courses (id) on delete restrict,
  name                text not null check (length(btrim(name)) between 1 and 120),
  starts_on           date,
  ends_on             date,
  timezone            text not null default 'Africa/Addis_Ababa',
  delivery_mode       text check (delivery_mode is null or delivery_mode in ('online', 'in_person', 'hybrid')), -- null = the course's
  languages           text[] check (languages is null or (cardinality(languages) >= 1 and languages <@ array['en','am'])),
  location            text check (location is null or length(location) <= 200),
  capacity            integer not null check (capacity between 1 and 10000),
  enrollment_status   text not null default 'closed' check (enrollment_status in ('open', 'closed')),
  enrollment_deadline date,
  status              text not null default 'planned' check (status in ('planned', 'active', 'completed', 'cancelled')),
  created_by          uuid references academy.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  check (ends_on is null or starts_on is null or ends_on >= starts_on),
  unique (id, course_id) -- lets enrollments carry course_id with a guaranteed match
);
create index cohorts_course_idx on academy.cohorts (course_id, status);
create index cohorts_open_idx on academy.cohorts (enrollment_status, starts_on);

create table academy.cohort_schedule_slots (
  id         uuid primary key default gen_random_uuid(),
  cohort_id  uuid not null references academy.cohorts (id) on delete cascade,
  weekday    smallint not null check (weekday between 1 and 7), -- ISO, 1 = Monday
  start_time time not null,
  end_time   time not null,
  created_at timestamptz not null default now(),
  check (end_time > start_time),
  unique (cohort_id, weekday, start_time)
);

create table academy.cohort_instructors (
  cohort_id  uuid not null references academy.cohorts (id) on delete cascade,
  user_id    uuid not null references academy.users (id) on delete cascade,
  role       text not null default 'lead' check (role in ('lead', 'assistant')),
  created_at timestamptz not null default now(),
  primary key (cohort_id, user_id)
);
create index cohort_instructors_user_idx on academy.cohort_instructors (user_id);

-- ---------------------------------------------------------------------------------------------------------------
-- Enrollment applications. Statuses:
--   submitted -> info_requested -> submitted (student replied) ...
--   submitted / info_requested -> approved | rejected ;  any open status -> withdrawn (by the student)
--   approved -> active (Phase 3: after payment is confirmed; ONLY 'active' grants course access) -> completed
--   approved / active -> cancelled
-- A student can hold at most one open application per cohort (unique partial index below).
-- ---------------------------------------------------------------------------------------------------------------
create table academy.enrollments (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references academy.users (id) on delete restrict,
  cohort_id          uuid not null,
  course_id          uuid not null,
  status             text not null default 'submitted'
                     check (status in ('submitted', 'info_requested', 'approved', 'rejected', 'withdrawn', 'active', 'completed', 'cancelled')),
  price_plan_id      uuid references academy.course_price_plans (id) on delete set null,
  quoted_amount      numeric(12,2), -- copied from the plan by the server at submission time; never taken from the browser
  quoted_currency    char(3),
  quoted_months      smallint,
  preferred_language text check (preferred_language is null or preferred_language in ('en', 'am')),
  experience         text check (experience is null or length(experience) <= 2000),
  motivation         text check (motivation is null or length(motivation) <= 2000),
  has_laptop         boolean,
  decision_message   text check (decision_message is null or length(decision_message) <= 2000), -- shown to the student
  internal_note      text check (internal_note is null or length(internal_note) <= 4000),     -- staff only
  decided_by         uuid references academy.users (id) on delete set null,
  decided_at         timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  foreign key (cohort_id, course_id) references academy.cohorts (id, course_id) on delete restrict
);
create unique index enrollments_one_open_per_cohort on academy.enrollments (user_id, cohort_id)
  where status not in ('rejected', 'withdrawn', 'cancelled');
create index enrollments_cohort_idx on academy.enrollments (cohort_id, status);
create index enrollments_status_idx on academy.enrollments (status, created_at desc);
create index enrollments_user_idx on academy.enrollments (user_id, created_at desc);
create index enrollments_course_idx on academy.enrollments (course_id);

create table academy.enrollment_events (
  id            bigint generated always as identity primary key,
  enrollment_id uuid not null references academy.enrollments (id) on delete cascade,
  from_status   text,
  to_status     text not null,
  actor_id      uuid references academy.users (id) on delete set null,
  message       text check (message is null or length(message) <= 2000),
  created_at    timestamptz not null default now()
);
create index enrollment_events_enrollment_idx on academy.enrollment_events (enrollment_id, id);

-- ---------------------------------------------------------------------------------------------------------------
-- Communication and materials (foundation; full features arrive in Phase 2)
-- ---------------------------------------------------------------------------------------------------------------
create table academy.announcements (
  id           uuid primary key default gen_random_uuid(),
  scope        text not null check (scope in ('global', 'course', 'cohort')),
  course_id    uuid references academy.courses (id) on delete cascade,
  cohort_id    uuid references academy.cohorts (id) on delete cascade,
  title        text not null check (length(btrim(title)) between 1 and 160),
  body         text not null check (length(body) <= 8000),
  status       text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  published_at timestamptz,
  created_by   uuid references academy.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check ((scope = 'global' and course_id is null and cohort_id is null)
      or (scope = 'course' and course_id is not null and cohort_id is null)
      or (scope = 'cohort' and cohort_id is not null))
);
create index announcements_scope_idx on academy.announcements (scope, status, published_at desc);

-- Files live in private object storage (Supabase Storage); this table holds only metadata. Downloads go through the
-- server, which checks enrollment and hands out a short-lived signed URL.
create table academy.materials (
  id             uuid primary key default gen_random_uuid(),
  course_id      uuid references academy.courses (id) on delete cascade,
  cohort_id      uuid references academy.cohorts (id) on delete cascade,
  title          text not null check (length(btrim(title)) between 1 and 160),
  storage_bucket text not null,
  storage_path   text not null,
  mime_type      text not null,
  size_bytes     bigint not null check (size_bytes between 1 and 52428800),
  visibility     text not null default 'enrolled' check (visibility in ('enrolled', 'instructors')),
  uploaded_by    uuid references academy.users (id) on delete set null,
  created_at     timestamptz not null default now(),
  check (course_id is not null or cohort_id is not null),
  unique (storage_bucket, storage_path)
);
create index materials_cohort_idx on academy.materials (cohort_id);
create index materials_course_idx on academy.materials (course_id);

-- ---------------------------------------------------------------------------------------------------------------
-- Payments and certificates (Phase 3 fills these; the shape is settled now so no redesign is needed)
-- ---------------------------------------------------------------------------------------------------------------
create table academy.payments (
  id                 uuid primary key default gen_random_uuid(),
  enrollment_id      uuid not null references academy.enrollments (id) on delete restrict,
  user_id            uuid not null references academy.users (id) on delete restrict,
  amount             numeric(12,2) not null check (amount > 0),
  currency           char(3) not null default 'ETB',
  method             text not null check (method in ('manual', 'cash', 'bank_transfer', 'telebirr', 'chapa')),
  status             text not null default 'pending' check (status in ('pending', 'succeeded', 'failed', 'refunded', 'cancelled')),
  provider_reference text,
  months_covered     smallint check (months_covered is null or months_covered between 1 and 24),
  paid_at            timestamptz,
  recorded_by        uuid references academy.users (id) on delete set null,
  metadata           jsonb not null default '{}',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create unique index payments_provider_ref_key on academy.payments (method, provider_reference) where provider_reference is not null;
create index payments_enrollment_idx on academy.payments (enrollment_id);
create index payments_status_idx on academy.payments (status, created_at desc);

create table academy.certificates (
  id                uuid primary key default gen_random_uuid(),
  enrollment_id     uuid not null unique references academy.enrollments (id) on delete restrict,
  user_id           uuid not null references academy.users (id) on delete restrict,
  course_id         uuid not null references academy.courses (id) on delete restrict,
  serial            text not null unique,
  verification_code text not null unique,
  issued_at         timestamptz not null default now(),
  revoked_at        timestamptz,
  revocation_reason text,
  issued_by         uuid references academy.users (id) on delete set null,
  created_at        timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------------------------
-- Editable site content
-- ---------------------------------------------------------------------------------------------------------------
-- FAQs: course_id null = general academy FAQ.
create table academy.faqs (
  id           uuid primary key default gen_random_uuid(),
  course_id    uuid references academy.courses (id) on delete cascade,
  position     integer not null default 0,
  question_en  text not null check (length(btrim(question_en)) between 1 and 300),
  answer_en    text not null check (length(answer_en) between 1 and 4000),
  question_am  text check (question_am is null or length(question_am) <= 300),
  answer_am    text check (answer_am is null or length(answer_am) <= 4000),
  is_published boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index faqs_course_idx on academy.faqs (course_id, position);

-- Editable pages such as the privacy policy and terms. Body is plain text with blank-line paragraphs and "## " headings;
-- it is escaped on output, never rendered as raw HTML.
create table academy.pages (
  slug       text not null check (slug in ('privacy', 'terms')),
  locale     text not null check (locale in ('en', 'am')),
  title      text not null check (length(btrim(title)) between 1 and 160),
  body       text not null check (length(body) <= 60000),
  updated_by uuid references academy.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (slug, locale)
);

create table academy.contact_messages (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid references academy.users (id) on delete set null,
  name       text not null check (length(btrim(name)) between 1 and 120),
  email      text not null check (length(email) between 3 and 254),
  phone      text check (phone is null or length(phone) <= 20),
  topic      text not null default 'general' check (topic in ('general', 'courses', 'enrollment', 'partnership', 'other')),
  message    text not null check (length(btrim(message)) between 1 and 4000),
  locale     text not null default 'en' check (locale in ('en', 'am')),
  status     text not null default 'new' check (status in ('new', 'read', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index contact_messages_status_idx on academy.contact_messages (status, created_at desc);

-- Append-only record of sensitive actions (role changes, suspensions, publishing, enrollment decisions...).
create table academy.audit_log (
  id          bigint generated always as identity primary key,
  actor_id    uuid references academy.users (id) on delete set null,
  action      text not null,
  entity_type text,
  entity_id   text,
  detail      jsonb,
  ip_hash     text,
  created_at  timestamptz not null default now()
);
create index audit_log_created_idx on academy.audit_log (created_at desc);
create index audit_log_actor_idx on academy.audit_log (actor_id);
create index audit_log_entity_idx on academy.audit_log (entity_type, entity_id);

-- updated_at triggers
do $$
declare t text;
begin
  foreach t in array array['users','student_profiles','instructor_profiles','course_categories','courses','course_translations',
                           'course_modules','course_price_plans','cohorts','enrollments','announcements','payments','faqs',
                           'pages','contact_messages']
  loop
    execute format('create trigger %I before update on academy.%I for each row execute function academy.touch_updated_at()', t || '_touch', t);
  end loop;
end $$;

insert into academy.schema_migrations (version, name) values ('0001', 'core_schema');

-- ============================== 0002_security.sql ==============================
-- Eagle Labs Academy: database security.
--
-- Four independent locks protect the data, on top of the application's own server-side permission checks:
--   1. The "academy" schema is private: do NOT add it to Supabase's "Exposed schemas" (Settings > API).
--   2. Supabase's API roles (anon, authenticated, service_role) and PUBLIC hold no privileges on it at all.
--   3. Row Level Security is enabled on every table, with a single policy that admits only the application role.
--   4. The application connects as "academy_app": a login role with only the table privileges Phase 1 needs
--      (for example: no DELETE on users or courses, append-only audit log, read-only payments and certificates).
-- Migrations run as a privileged role (Supabase "postgres"), never as academy_app.
-- After this migration, set the role's password once:   alter role academy_app with password '<long random password>';

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'academy_app') then
    create role academy_app login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
  end if;
end $$;
alter role academy_app set search_path = academy, pg_temp;
alter role academy_app set statement_timeout = '15s';
alter role academy_app set idle_in_transaction_session_timeout = '30s';

-- Lock 2: strip every API role (they exist on Supabase; elsewhere only PUBLIC is touched).
do $$
declare r text;
begin
  execute 'revoke all on schema academy from public';
  execute 'revoke all on all tables in schema academy from public';
  execute 'revoke all on all sequences in schema academy from public';
  execute 'revoke all on all functions in schema academy from public';
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema academy from %I', r);
      execute format('revoke all on all tables in schema academy from %I', r);
      execute format('revoke all on all sequences in schema academy from %I', r);
      execute format('revoke all on all functions in schema academy from %I', r);
      execute format('alter default privileges in schema academy revoke all on tables from %I', r);
      execute format('alter default privileges in schema academy revoke all on sequences from %I', r);
      execute format('alter default privileges in schema academy revoke all on functions from %I', r);
    end if;
  end loop;
end $$;

-- Lock 4: least privilege for the application.
grant usage on schema academy to academy_app;
grant select                         on academy.schema_migrations     to academy_app;
grant select, insert, update         on academy.users                 to academy_app;
grant select, insert, delete         on academy.user_roles            to academy_app;
grant select, insert, update, delete on academy.sessions              to academy_app;
grant select, insert, update, delete on academy.auth_tokens           to academy_app;
grant select, insert, update, delete on academy.rate_limits           to academy_app;
grant select, insert, update         on academy.student_profiles      to academy_app;
grant select, insert, update         on academy.instructor_profiles   to academy_app;
grant select, insert, update, delete on academy.course_categories     to academy_app;
grant select, insert, update         on academy.courses               to academy_app;
grant select, insert, update, delete on academy.course_translations   to academy_app;
grant select, insert, update, delete on academy.course_modules        to academy_app;
grant select, insert, update         on academy.course_price_plans    to academy_app;
grant select, insert, update, delete on academy.course_instructors    to academy_app;
grant select, insert, update         on academy.cohorts               to academy_app;
grant select, insert, update, delete on academy.cohort_schedule_slots to academy_app;
grant select, insert, update, delete on academy.cohort_instructors    to academy_app;
grant select, insert, update         on academy.enrollments           to academy_app;
grant select, insert                 on academy.enrollment_events     to academy_app; -- append-only history
grant select, insert, update         on academy.announcements         to academy_app;
grant select                         on academy.materials             to academy_app; -- uploads arrive in Phase 2
grant select                         on academy.payments              to academy_app; -- Phase 3
grant select                         on academy.certificates          to academy_app; -- Phase 3
grant select, insert, update, delete on academy.faqs                  to academy_app;
grant select, insert, update         on academy.pages                 to academy_app;
grant select, insert, update         on academy.contact_messages      to academy_app;
grant select, insert                 on academy.audit_log             to academy_app; -- append-only
grant usage on all sequences in schema academy to academy_app;
grant execute on function academy.touch_updated_at() to academy_app;

-- Lock 3: Row Level Security on every table, admitting only the application role.
do $$
declare t text;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'academy' and c.relkind = 'r' order by 1
  loop
    execute format('alter table academy.%I enable row level security', t);
    execute format('alter table academy.%I force row level security', t);
    execute format('create policy academy_app_only on academy.%I for all to academy_app using (true) with check (true)', t);
  end loop;
end $$;

-- Self-check: refuse to finish if any lock is missing.
do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'academy' and c.relkind = 'r' and not c.relrowsecurity;
  if bad is not null then raise exception 'Row Level Security is not enabled on: %', bad; end if;

  select string_agg(distinct table_name || ' -> ' || grantee, ', ') into bad from information_schema.role_table_grants
   where table_schema = 'academy' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC');
  if bad is not null then raise exception 'API roles still hold table privileges: %', bad; end if;

  select string_agg(distinct p.policyname || ' on ' || p.tablename, ', ') into bad from pg_policies p
   where p.schemaname = 'academy' and not (p.roles = array['academy_app']::name[]);
  if bad is not null then raise exception 'A policy is not restricted to academy_app: %', bad; end if;
end $$;

insert into academy.schema_migrations (version, name) values ('0002', 'security');

-- ============================== 0003_initial_catalog.sql ==============================
-- Eagle Labs Academy: the initial programs, general FAQs and the legal pages.
-- This is real configuration (the courses the academy offers), not demo data. Every value here is editable in the
-- administration dashboard; nothing about these courses is hard-coded in the application.
-- No cohorts are created: intake dates, capacity and location are set by an administrator when an intake is planned.
-- Amharic text should be reviewed by a native speaker before launch.

insert into academy.course_categories (slug, name_en, name_am, position) values
  ('programming',             'Programming',             'ፕሮግራሚንግ',       1),
  ('artificial-intelligence', 'Artificial Intelligence', 'አርቴፊሻል ኢንተለጀንስ', 2),
  ('web-development',         'Web Development',         'ዌብ ዴቨሎፕመንት',     3);

insert into academy.courses (slug, category_id, status, level, delivery_mode, duration_weeks, session_count, schedule_days, languages,
                             cover_image_url, is_featured, position, published_at) values
  ('python-programming', (select id from academy.course_categories where slug = 'programming'),
     'published', 'beginner', 'online', 4, 12, '{1,3,5}', '{en,am}', '/img/courses/python.svg', true, 1, now()),
  ('ai-mastery', (select id from academy.course_categories where slug = 'artificial-intelligence'),
     'published', 'beginner', 'in_person', 8, 24, '{1,3,5}', '{en,am}', '/img/courses/ai.svg', true, 2, now()),
  ('vip-web-development', (select id from academy.course_categories where slug = 'web-development'),
     'published', 'beginner', 'hybrid', null, null, '{2,4,6}', '{en,am}', '/img/courses/web.svg', true, 3, now());

-- Pricing: 1000 ETB per month; a two-month course paid in full up front is 1500 ETB.
insert into academy.course_price_plans (course_id, kind, amount, currency, months) values
  ((select id from academy.courses where slug = 'python-programming'),  'monthly',     1000, 'ETB', null),
  ((select id from academy.courses where slug = 'ai-mastery'),          'monthly',     1000, 'ETB', null),
  ((select id from academy.courses where slug = 'ai-mastery'),          'full_course', 1500, 'ETB', 2),
  ((select id from academy.courses where slug = 'vip-web-development'), 'monthly',     1000, 'ETB', null);

-- ---------------------------------------------------------------------------------------------------------------
-- Python Programming
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'en', 'Python Programming',
  $t$Write real Python from your very first session.$t$,
  $t$A live online course for complete beginners. Learn Python step by step through guided exercises and assignments, taught in English and Amharic.$t$,
  $t$Python is one of the most useful first programming languages: it is readable, widely used and practical from day one. In this course you learn it live with an instructor, three times a week, and practise every concept straight away.

Each session combines a short explanation with hands-on exercises. Between sessions you complete assignments that build on what you learned, so by the final week you are writing complete programs on your own.

Sessions are taught in English and Amharic.$t$,
  $t$Complete beginners. No previous programming experience is needed.$t$,
  $t$By the end you can write, run and debug small Python programs that solve everyday problems.$t$,
  $j$["Set up Python and run your first programs", "Work with variables, data types, input and output", "Make decisions with conditions and repeat work with loops", "Organise your code into functions", "Store and use data with lists and dictionaries", "Read error messages and fix your own bugs", "Build a small practical program from scratch"]$j$::jsonb,
  $j$["A laptop or desktop computer (Windows, macOS or Linux)", "A stable internet connection for the live sessions", "Basic computer skills: typing, files and folders"]$j$::jsonb
from academy.courses where slug = 'python-programming';

insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'am', 'የፓይተን ፕሮግራሚንግ',
  $t$ከመጀመሪያው ክፍለ ጊዜ ጀምሮ እውነተኛ የፓይተን ኮድ ይጻፉ።$t$,
  $t$ለሙሉ ጀማሪዎች የተዘጋጀ የቀጥታ ኦንላይን ኮርስ። በተመሩ ልምምዶችና የቤት ስራዎች ፓይተንን ደረጃ በደረጃ ይማሩ፤ ትምህርቱ በእንግሊዝኛና በአማርኛ ይሰጣል።$t$,
  $t$ፓይተን ለመጀመሪያ ጊዜ ፕሮግራሚንግ ለሚማሩ በጣም ጠቃሚ ቋንቋ ነው፤ ለማንበብ ቀላል፣ በስፋት የሚሰራበትና ከመጀመሪያው ቀን ጀምሮ ተግባራዊ ነው። በዚህ ኮርስ ከአሰልጣኝ ጋር በቀጥታ፣ በሳምንት ሶስት ጊዜ ይማራሉ፤ እያንዳንዱን ጽንሰ ሀሳብ ወዲያውኑ ይለማመዳሉ።

እያንዳንዱ ክፍለ ጊዜ አጭር ማብራሪያንና ተግባራዊ ልምምዶችን ያጣምራል። በክፍለ ጊዜዎች መካከል በተማሩት ላይ የሚገነቡ የቤት ስራዎችን ይሰራሉ፤ በመጨረሻው ሳምንት ሙሉ ፕሮግራሞችን በራስዎ ይጽፋሉ።

ትምህርቱ በእንግሊዝኛና በአማርኛ ይሰጣል።$t$,
  $t$ሙሉ ጀማሪዎች። ቀደም ያለ የፕሮግራሚንግ ልምድ አያስፈልግም።$t$,
  $t$በኮርሱ መጨረሻ የዕለት ተዕለት ችግሮችን የሚፈቱ ትናንሽ የፓይተን ፕሮግራሞችን መጻፍ፣ ማስኬድና ስህተቶቻቸውን ማረም ይችላሉ።$t$,
  $j$["ፓይተንን መጫንና የመጀመሪያ ፕሮግራሞችዎን ማስኬድ", "ከተለዋዋጮች፣ ከዳታ አይነቶች፣ ከግብዓትና ከውጤት ጋር መስራት", "በሁኔታዎች ውሳኔ መስጠትና በሉፖች ስራን መድገም", "ኮድዎን በፋንክሽኖች ማደራጀት", "ዳታን በሊስቶችና በዲክሽነሪዎች ማስቀመጥና መጠቀም", "የስህተት መልዕክቶችን ማንበብና የራስዎን ስህተቶች ማረም", "ትንሽ ተግባራዊ ፕሮግራም ከባዶ መገንባት"]$j$::jsonb,
  $j$["ላፕቶፕ ወይም ዴስክቶፕ ኮምፒውተር (Windows፣ macOS ወይም Linux)", "ለቀጥታ ክፍለ ጊዜዎች የተረጋጋ የኢንተርኔት ግንኙነት", "መሰረታዊ የኮምፒውተር ክህሎት፦ መተየብ፣ ፋይሎችና ፎልደሮች"]$j$::jsonb
from academy.courses where slug = 'python-programming';

insert into academy.course_modules (course_id, position, title_en, title_am, summary_en, summary_am)
select c.id, m.position, m.title_en, m.title_am, m.summary_en, m.summary_am
from academy.courses c, (values
  (1, 'Week 1: Getting started', 'ሳምንት 1፦ መጀመር',
      'Installing Python, running programs, variables, data types, input and output.',
      'ፓይተንን መጫን፣ ፕሮግራሞችን ማስኬድ፣ ተለዋዋጮች፣ የዳታ አይነቶች፣ ግብዓትና ውጤት።'),
  (2, 'Week 2: Decisions and loops', 'ሳምንት 2፦ ውሳኔዎችና ሉፖች',
      'Comparisons, if / elif / else, while and for loops, with practical exercises.',
      'ንጽጽሮች፣ if / elif / else፣ while እና for ሉፖች ከተግባራዊ ልምምዶች ጋር።'),
  (3, 'Week 3: Functions and collections', 'ሳምንት 3፦ ፋንክሽኖችና ስብስቦች',
      'Writing your own functions, lists, dictionaries and working with groups of data.',
      'የራስዎን ፋንክሽኖች መጻፍ፣ ሊስቶች፣ ዲክሽነሪዎችና የዳታ ስብስቦችን መጠቀም።'),
  (4, 'Week 4: Building real programs', 'ሳምንት 4፦ እውነተኛ ፕሮግራሞችን መገንባት',
      'Handling errors, reading and writing files, and a small final program.',
      'ስህተቶችን ማስተናገድ፣ ፋይሎችን ማንበብና መጻፍ፣ እና ትንሽ የመጨረሻ ፕሮግራም።')
) as m(position, title_en, title_am, summary_en, summary_am)
where c.slug = 'python-programming';

-- ---------------------------------------------------------------------------------------------------------------
-- AI Mastery
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'en', 'AI Mastery',
  $t$Use AI with confidence in your studies, your work and your business.$t$,
  $t$An eight-week, in-person course for complete beginners: 24 sessions covering AI fundamentals, productivity, creativity, business applications, coding assistance and automation.$t$,
  $t$Artificial intelligence tools are changing how people study, work and run businesses. This course teaches you how they work, what they are good at, where they fail, and how to use them responsibly to get real results.

You meet in person three times a week for eight weeks. Every session is practical: you use AI tools on real tasks, from writing and research to planning, simple coding help and automating repetitive work.

No technical background is required. You finish with workflows you can apply straight away in your studies, your job or your business.$t$,
  $t$Complete beginners: students, professionals and business owners who want to use AI effectively. No technical background is needed.$t$,
  $t$You will understand how modern AI tools work, use them confidently for everyday tasks, and build simple AI-assisted workflows and automations.$t$,
  $j$["Understand what AI is, how today's tools work and where their limits are", "Write clear prompts that produce useful, reliable results", "Use AI to plan, write, research and study faster", "Create images, presentations and other content with AI tools", "Apply AI to business tasks such as marketing, customer communication and analysis", "Use AI as a coding assistant, even as a beginner", "Automate repetitive tasks by connecting tools together", "Use AI responsibly: check facts, protect privacy and avoid common mistakes"]$j$::jsonb,
  $j$["No previous AI or programming experience needed", "Basic computer and internet skills"]$j$::jsonb
from academy.courses where slug = 'ai-mastery';

insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'am', 'AI ማስተሪ',
  $t$AIን በትምህርትዎ፣ በስራዎና በንግድዎ በልበ ሙሉነት ይጠቀሙ።$t$,
  $t$ለሙሉ ጀማሪዎች የተዘጋጀ የስምንት ሳምንት በአካል የሚሰጥ ኮርስ፤ 24 ክፍለ ጊዜዎች፦ የAI መሰረታዊ ጽንሰ ሀሳቦች፣ ምርታማነት፣ ፈጠራ፣ የንግድ አተገባበር፣ የኮዲንግ እገዛና አውቶሜሽን።$t$,
  $t$የAI መሳሪያዎች ሰዎች የሚማሩበትን፣ የሚሰሩበትንና ንግድ የሚመሩበትን መንገድ እየቀየሩ ነው። ይህ ኮርስ እንዴት እንደሚሰሩ፣ በምን ጥሩ እንደሆኑ፣ የት እንደሚሳሳቱ እና እውነተኛ ውጤት ለማግኘት በኃላፊነት እንዴት መጠቀም እንደሚቻል ያስተምራል።

ለስምንት ሳምንታት በሳምንት ሶስት ጊዜ በአካል ይገናኛሉ። እያንዳንዱ ክፍለ ጊዜ ተግባራዊ ነው፤ ከጽሑፍና ጥናት እስከ እቅድ፣ ቀላል የኮዲንግ እገዛና ተደጋጋሚ ስራዎችን አውቶሜት ማድረግ ድረስ AIን በእውነተኛ ስራዎች ላይ ይጠቀማሉ።

ቴክኒካዊ ዳራ አያስፈልግም። ኮርሱን ሲጨርሱ በትምህርትዎ፣ በስራዎ ወይም በንግድዎ ወዲያውኑ ሊተገብሯቸው የሚችሉ የስራ ሂደቶች ይኖሩዎታል።$t$,
  $t$ሙሉ ጀማሪዎች፦ AIን በአግባቡ መጠቀም የሚፈልጉ ተማሪዎች፣ ባለሙያዎችና የንግድ ባለቤቶች። ቴክኒካዊ ዳራ አያስፈልግም።$t$,
  $t$ዘመናዊ የAI መሳሪያዎች እንዴት እንደሚሰሩ ይረዳሉ፣ ለዕለት ተዕለት ስራዎች በልበ ሙሉነት ይጠቀማሉ፣ እንዲሁም ቀላል በAI የታገዙ የስራ ሂደቶችንና አውቶሜሽኖችን ይገነባሉ።$t$,
  $j$["AI ምን እንደሆነ፣ የዛሬ መሳሪያዎች እንዴት እንደሚሰሩና ገደባቸውን መረዳት", "ጠቃሚና አስተማማኝ ውጤት የሚሰጡ ግልጽ ፕሮምፕቶችን መጻፍ", "በAI በመታገዝ በፍጥነት ማቀድ፣ መጻፍ፣ ማጥናትና መማር", "በAI መሳሪያዎች ምስሎችን፣ ፕሬዘንቴሽኖችንና ሌሎች ይዘቶችን መፍጠር", "AIን እንደ ማርኬቲንግ፣ የደንበኛ ግንኙነትና ትንተና ባሉ የንግድ ስራዎች ላይ መተግበር", "ጀማሪ ሆነውም AIን እንደ ኮዲንግ ረዳት መጠቀም", "መሳሪያዎችን በማገናኘት ተደጋጋሚ ስራዎችን አውቶሜት ማድረግ", "AIን በኃላፊነት መጠቀም፦ እውነታን ማረጋገጥ፣ ግላዊነትን መጠበቅና የተለመዱ ስህተቶችን ማስወገድ"]$j$::jsonb,
  $j$["ቀደም ያለ የAI ወይም የፕሮግራሚንግ ልምድ አያስፈልግም", "መሰረታዊ የኮምፒውተርና የኢንተርኔት ክህሎት"]$j$::jsonb
from academy.courses where slug = 'ai-mastery';

insert into academy.course_modules (course_id, position, title_en, title_am, summary_en, summary_am)
select c.id, m.position, m.title_en, m.title_am, m.summary_en, m.summary_am
from academy.courses c, (values
  (1, 'Week 1: AI fundamentals', 'ሳምንት 1፦ የAI መሰረታዊ ጽንሰ ሀሳቦች',
      'What AI is, how large language models work, their strengths, their limits and safe use.',
      'AI ምንድነው፣ ትላልቅ የቋንቋ ሞዴሎች እንዴት ይሰራሉ፣ ጥንካሬዎቻቸው፣ ገደቦቻቸውና ደህንነቱ የተጠበቀ አጠቃቀም።'),
  (2, 'Week 2: Prompting that works', 'ሳምንት 2፦ ውጤታማ ፕሮምፕቲንግ',
      'Writing clear instructions, giving context, iterating and checking results.',
      'ግልጽ መመሪያዎችን መጻፍ፣ አውድ መስጠት፣ ደጋግሞ ማሻሻልና ውጤቶችን ማረጋገጥ።'),
  (3, 'Week 3: Productivity', 'ሳምንት 3፦ ምርታማነት',
      'Research, writing, summarising, planning and studying with AI.',
      'በAI ጥናት፣ ጽሑፍ፣ ማጠቃለል፣ እቅድ ማውጣትና መማር።'),
  (4, 'Week 4: Creativity', 'ሳምንት 4፦ ፈጠራ',
      'Images, design ideas, presentations and content creation.',
      'ምስሎች፣ የዲዛይን ሀሳቦች፣ ፕሬዘንቴሽኖችና የይዘት ፈጠራ።'),
  (5, 'Week 5: AI for business', 'ሳምንት 5፦ AI ለንግድ',
      'Marketing, customer communication, documents and simple analysis.',
      'ማርኬቲንግ፣ የደንበኛ ግንኙነት፣ ሰነዶችና ቀላል ትንተና።'),
  (6, 'Week 6: Coding assistance', 'ሳምንት 6፦ የኮዲንግ እገዛ',
      'Using AI to read, write and fix simple code as a beginner.',
      'ጀማሪ ሆነው ቀላል ኮድን ለማንበብ፣ ለመጻፍና ለማረም AIን መጠቀም።'),
  (7, 'Week 7: Automation', 'ሳምንት 7፦ አውቶሜሽን',
      'Connecting tools together to automate repetitive tasks.',
      'ተደጋጋሚ ስራዎችን አውቶሜት ለማድረግ መሳሪያዎችን ማገናኘት።'),
  (8, 'Week 8: Your AI workflow', 'ሳምንት 8፦ የእርስዎ የAI የስራ ሂደት',
      'Designing and presenting a personal or business AI workflow.',
      'የግል ወይም የንግድ AI የስራ ሂደትን መንደፍና ማቅረብ።')
) as m(position, title_en, title_am, summary_en, summary_am)
where c.slug = 'ai-mastery';

-- ---------------------------------------------------------------------------------------------------------------
-- VIP Web Development
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'en', 'VIP Web Development',
  $t$Go from beginner to building and launching your own web application.$t$,
  $t$A hybrid, project-based course for beginners. Learn to build websites and web applications step by step, and finish with a substantial original project of your own.$t$,
  $t$This course is for beginners who want to build real things on the web. You learn the foundations of HTML, CSS and JavaScript, then move on to interactive pages, web applications, data and deployment.

Learning is project-based: every stage ends with something you have built yourself. The course runs in a hybrid format, combining in-person and online sessions on Tuesdays, Thursdays and Saturdays.

It ends with a substantial original project that you design, build and launch.$t$,
  $t$Beginners who want to build websites and web applications. No previous coding experience is required.$t$,
  $t$A substantial original web project, designed and built by you, and the skills to keep building on your own.$t$,
  $j$["Structure web pages with semantic HTML", "Design responsive layouts with modern CSS that work on phones and desktops", "Add interactivity with JavaScript", "Build multi-page websites and simple web applications", "Work with forms, data and basic back-end concepts", "Use Git and GitHub to manage your code", "Deploy your projects so anyone can visit them", "Plan, build and present an original final project"]$j$::jsonb,
  $j$["No previous coding experience required", "A laptop or desktop computer", "Basic computer skills"]$j$::jsonb
from academy.courses where slug = 'vip-web-development';

insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
select id, 'am', 'VIP የዌብ ዴቨሎፕመንት',
  $t$ከጀማሪነት ተነስተው የራስዎን የዌብ መተግበሪያ ይገንቡና ያስጀምሩ።$t$,
  $t$ለጀማሪዎች የተዘጋጀ ሀይብሪድ፣ በፕሮጀክት ላይ የተመሰረተ ኮርስ። ዌብሳይቶችንና የዌብ መተግበሪያዎችን ደረጃ በደረጃ መገንባት ይማሩ፤ በመጨረሻም የራስዎ የሆነ ትልቅ ኦሪጅናል ፕሮጀክት ይሰራሉ።$t$,
  $t$ይህ ኮርስ በዌብ ላይ እውነተኛ ነገሮችን መገንባት ለሚፈልጉ ጀማሪዎች ነው። የHTML፣ CSS እና JavaScript መሰረቶችን ይማራሉ፤ ከዚያም ወደ ተግባቢ ገጾች፣ የዌብ መተግበሪያዎች፣ ዳታና ዲፕሎይመንት ይሸጋገራሉ።

ትምህርቱ በፕሮጀክት ላይ የተመሰረተ ነው፤ እያንዳንዱ ደረጃ እርስዎ በገነቡት ነገር ይጠናቀቃል። ኮርሱ ማክሰኞ፣ ሐሙስና ቅዳሜ በአካልና በኦንላይን ክፍለ ጊዜዎች በሀይብሪድ መልክ ይሰጣል።

ኮርሱ እርስዎ በሚነድፉት፣ በሚገነቡትና በሚያስጀምሩት ትልቅ ኦሪጅናል ፕሮጀክት ይጠናቀቃል።$t$,
  $t$ዌብሳይቶችንና የዌብ መተግበሪያዎችን መገንባት የሚፈልጉ ጀማሪዎች። ቀደም ያለ የኮዲንግ ልምድ አያስፈልግም።$t$,
  $t$በእርስዎ የተነደፈና የተገነባ ትልቅ ኦሪጅናል የዌብ ፕሮጀክት፣ እንዲሁም በራስዎ መገንባትዎን ለመቀጠል የሚያስችል ክህሎት።$t$,
  $j$["በሴማንቲክ HTML የዌብ ገጾችን ማዋቀር", "በስልክና በዴስክቶፕ የሚሰሩ ሪስፖንሲቭ ሌይአውቶችን በዘመናዊ CSS መንደፍ", "በJavaScript ተግባቢነትን መጨመር", "ባለብዙ ገጽ ዌብሳይቶችንና ቀላል የዌብ መተግበሪያዎችን መገንባት", "ከፎርሞች፣ ከዳታና ከመሰረታዊ የባክኤንድ ጽንሰ ሀሳቦች ጋር መስራት", "ኮድዎን ለማስተዳደር Git እና GitHubን መጠቀም", "ማንም ሰው እንዲጎበኛቸው ፕሮጀክቶችዎን ዲፕሎይ ማድረግ", "ኦሪጅናል የመጨረሻ ፕሮጀክት ማቀድ፣ መገንባትና ማቅረብ"]$j$::jsonb,
  $j$["ቀደም ያለ የኮዲንግ ልምድ አያስፈልግም", "ላፕቶፕ ወይም ዴስክቶፕ ኮምፒውተር", "መሰረታዊ የኮምፒውተር ክህሎት"]$j$::jsonb
from academy.courses where slug = 'vip-web-development';

insert into academy.course_modules (course_id, position, title_en, title_am, summary_en, summary_am)
select c.id, m.position, m.title_en, m.title_am, m.summary_en, m.summary_am
from academy.courses c, (values
  (1, 'Web foundations', 'የዌብ መሰረቶች',
      'How the web works, HTML structure and your first pages.',
      'ዌብ እንዴት እንደሚሰራ፣ የHTML መዋቅርና የመጀመሪያ ገጾችዎ።'),
  (2, 'Styling and layout', 'ስታይልና ሌይአውት',
      'CSS, typography, colour, Flexbox, Grid and responsive design.',
      'CSS፣ ታይፖግራፊ፣ ቀለም፣ Flexbox፣ Grid እና ሪስፖንሲቭ ዲዛይን።'),
  (3, 'JavaScript essentials', 'የJavaScript መሰረታዊያን',
      'Variables, functions, events and changing the page with JavaScript.',
      'ተለዋዋጮች፣ ፋንክሽኖች፣ ኢቨንቶችና ገጹን በJavaScript መቀየር።'),
  (4, 'Interactive websites', 'ተግባቢ ዌብሳይቶች',
      'Forms, validation, data and building interactive features.',
      'ፎርሞች፣ ማረጋገጫ፣ ዳታና ተግባቢ ባህሪያትን መገንባት።'),
  (5, 'Web applications', 'የዌብ መተግበሪያዎች',
      'Structuring an application, working with APIs and storing data.',
      'መተግበሪያን ማዋቀር፣ ከAPIዎች ጋር መስራትና ዳታ ማስቀመጥ።'),
  (6, 'Tools and deployment', 'መሳሪያዎችና ዲፕሎይመንት',
      'Git, GitHub, hosting and launching your work online.',
      'Git፣ GitHub፣ ሆስቲንግና ስራዎን ኦንላይን ማስጀመር።'),
  (7, 'Final project', 'የመጨረሻ ፕሮጀክት',
      'Designing, building and launching a substantial original project.',
      'ትልቅ ኦሪጅናል ፕሮጀክት መንደፍ፣ መገንባትና ማስጀመር።')
) as m(position, title_en, title_am, summary_en, summary_am)
where c.slug = 'vip-web-development';

-- ---------------------------------------------------------------------------------------------------------------
-- General FAQs (describe how the platform actually works)
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.faqs (course_id, position, question_en, answer_en, question_am, answer_am) values
  (null, 1, 'Who are the courses for?',
   'Our current programs are designed for beginners. Each course page lists who it is for and any prerequisites.',
   'ኮርሶቹ ለማን ናቸው?',
   'አሁን ያሉን ፕሮግራሞች ለጀማሪዎች የተዘጋጁ ናቸው። እያንዳንዱ የኮርስ ገጽ ኮርሱ ለማን እንደሆነና ቅድመ ሁኔታዎቹን ይዘረዝራል።'),
  (null, 2, 'How do I enroll?',
   'Open the course you want, choose an open intake and select Apply. You will be asked to create an account or sign in, then submit a short application. You can follow its status from your dashboard.',
   'እንዴት መመዝገብ እችላለሁ?',
   'የሚፈልጉትን ኮርስ ይክፈቱ፣ ክፍት የሆነ ዙር ይምረጡና "ያመልክቱ" የሚለውን ይጫኑ። አካውንት እንዲፈጥሩ ወይም እንዲገቡ ይጠየቃሉ፤ ከዚያም አጭር ማመልከቻ ያስገባሉ። ሁኔታውን ከዳሽቦርድዎ መከታተል ይችላሉ።'),
  (null, 3, 'Does submitting an application guarantee a place?',
   'No. Every application is reviewed by our team, and places in each intake are limited. We may approve your application, ask you for more information, or let you know if we cannot offer a place.',
   'ማመልከቻ ማስገባት ቦታ ያረጋግጣል?',
   'አያረጋግጥም። እያንዳንዱ ማመልከቻ በቡድናችን ይገመገማል፤ የእያንዳንዱ ዙር ቦታዎች ውስን ናቸው። ማመልከቻዎን ልናጸድቅ፣ ተጨማሪ መረጃ ልንጠይቅ ወይም ቦታ መስጠት ካልቻልን ልናሳውቅዎ እንችላለን።'),
  (null, 4, 'How much do the courses cost?',
   'Prices are shown on each course page in Ethiopian birr. Courses are priced per month, and some longer courses also offer a lower price when you pay for the full course up front.',
   'ኮርሶቹ ስንት ያስከፍላሉ?',
   'ዋጋዎች በእያንዳንዱ የኮርስ ገጽ ላይ በኢትዮጵያ ብር ተገልጸዋል። ኮርሶች በወር ይከፈላሉ፤ አንዳንድ ረዘም ያሉ ኮርሶች ሙሉውን ኮርስ አስቀድመው ሲከፍሉ ቅናሽ ዋጋ ያቀርባሉ።'),
  (null, 5, 'How do I pay?',
   'Once your application is approved, our team contacts you with payment instructions. Your place is confirmed after payment.',
   'እንዴት እከፍላለሁ?',
   'ማመልከቻዎ ከጸደቀ በኋላ ቡድናችን የክፍያ መመሪያዎችን ይዞ ያገኝዎታል። ቦታዎ የሚረጋገጠው ከክፍያ በኋላ ነው።'),
  (null, 6, 'Which languages are the courses taught in?',
   'Each course page shows its teaching languages. Our current programs are offered in English and Amharic.',
   'ኮርሶቹ በየትኛው ቋንቋ ይሰጣሉ?',
   'እያንዳንዱ የኮርስ ገጽ የማስተማሪያ ቋንቋዎቹን ያሳያል። አሁን ያሉን ፕሮግራሞች በእንግሊዝኛና በአማርኛ ይሰጣሉ።'),
  (null, 7, 'What is the difference between online, in-person and hybrid courses?',
   'Online courses are taught live over the internet. In-person courses meet at a physical location. Hybrid courses combine both. The format of each course and intake is shown on its page.',
   'በኦንላይን፣ በአካልና በሀይብሪድ ኮርሶች መካከል ያለው ልዩነት ምንድነው?',
   'የኦንላይን ኮርሶች በኢንተርኔት በቀጥታ ይሰጣሉ። በአካል የሚሰጡ ኮርሶች በአንድ ቦታ ይካሄዳሉ። ሀይብሪድ ኮርሶች ሁለቱንም ያጣምራሉ። የእያንዳንዱ ኮርስና ዙር አይነት በገጹ ላይ ይታያል።'),
  (null, 8, 'How can I contact you?',
   'Use the contact page or email eaglelabs7575@gmail.com. We reply as soon as we can.',
   'እንዴት ላገኛችሁ እችላለሁ?',
   'የመገናኛ ገጹን ይጠቀሙ ወይም በ eaglelabs7575@gmail.com ኢሜይል ይላኩ። በተቻለ ፍጥነት እንመልሳለን።');

-- ---------------------------------------------------------------------------------------------------------------
-- Legal pages. They describe what this platform actually does; they make no claims of compliance with any specific law.
-- Have them reviewed by a qualified lawyer before launch; edit them in Admin > Pages.
-- ---------------------------------------------------------------------------------------------------------------
insert into academy.pages (slug, locale, title, body) values
('privacy', 'en', 'Privacy Policy', $p$## Who we are
Eagle Labs Academy is the education division of Eagle Labs. In this policy, "we" and "us" mean Eagle Labs Academy. You can contact us at eaglelabs7575@gmail.com.

## Information we collect
Account information: your full name, your email address, your password and, if you choose to give it, your phone number. Your password is stored only as a secure one-way hash; we cannot read it.

Profile information you choose to add, such as your city, country, education level and occupation.

Enrollment applications: the course and intake you apply for, your answers on the application form, the price option you select and the status of your application.

Messages you send us through the contact form.

Security information: records of your sign-in sessions and limited request records used to prevent abuse. Network addresses used for abuse prevention are stored only in a hashed form.

## How we use your information
To create and protect your account. To review your applications and contact you about them. To reply to your messages. To organise and run the courses you join. To keep the service secure and prevent misuse.

We do not sell your personal information.

## Cookies
We use only the cookies the website needs to work: a session cookie that keeps you signed in, a security cookie that protects forms against cross-site request forgery, and a cookie that remembers your language. We do not use advertising or tracking cookies.

## Who can see your information
Authorised Eagle Labs Academy administrators. Instructors can see the names and email addresses of students who are approved for the intakes they teach.

We use service providers to run the platform: website hosting, a database provider and an email delivery service. They process information only to provide those services to us.

## How long we keep information
We keep your account information while your account exists. Expired sign-in sessions and expired one-time links are deleted automatically. You can ask us to correct or delete your information at any time.

## Your choices
You can update your profile from your account at any time. To ask for a copy of your information, a correction or deletion, contact us at eaglelabs7575@gmail.com.

## Changes to this policy
When our practices change we will update this page.$p$),
('terms', 'en', 'Terms and Conditions', $p$## About these terms
These terms apply when you use the Eagle Labs Academy website and its services. By creating an account or applying for a course, you agree to them.

## Your account
Give accurate information and keep it up to date. Keep your password private; you are responsible for activity on your account. One account per person. We may suspend accounts that misuse the service or break these terms.

## Applications and enrollment
Submitting an application does not guarantee a place. Places in each intake are limited. We review every application and may approve it, decline it or ask you for more information. After approval we contact you with payment instructions. Your place is confirmed, and course access begins, only once your enrollment is confirmed.

## Fees
Fees are shown on each course page in Ethiopian birr (ETB). Where offered, you can pay monthly or pay for the full course up front. If you have questions about fees or refunds, contact us before you pay.

## Changes to courses
Schedules, locations, instructors and course content may change. We will inform enrolled students of changes that affect them.

## Acceptable use
Do not share your account, try to access other people's information, interfere with the service, or behave disrespectfully towards instructors or other students.

## Course materials
Course materials are provided for your personal learning. Do not copy, sell or redistribute them without our permission.

## Availability
We work to keep the website available and accurate, but we cannot guarantee that it will always be uninterrupted or error-free.

## Changes to these terms
We may update these terms. When we do, we will update this page.

## Contact
eaglelabs7575@gmail.com$p$);

insert into academy.schema_migrations (version, name) values ('0003', 'initial_catalog');

-- ============================== 0004_learning.sql ==============================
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

-- ============================== 0005_business.sql ==============================
-- Eagle Labs Academy, Phase 3: business operations.
--
-- Money rules enforced here, not only in the application:
--   * Amounts are numeric(12,2). Once a payment row exists its amount, currency, student and enrollment can never be
--     changed by the application (column-level UPDATE grants).
--   * Every payment status change is written to payment_events by a trigger, and impossible transitions
--     (e.g. rejected -> approved) are refused by the database.
--   * One transaction reference / provider transaction id can back only one live (non-rejected, non-cancelled) payment.
--   * Only one open (pending / under review) payment per enrollment at a time.
--   * Receipt numbers are gapless per year and issued only for approved payments.
--   * A refund can never exceed what is left of the payment (checked under a row lock by the application, and the
--     payment's refunded total is kept in a column guarded by a CHECK).
-- Nothing in this migration deletes data. Existing manual payment records from Phase 2 are kept and mapped.

-- ---------------------------------------------------------------------------------------------------------------
-- Settings (validated by the application; see src/services/settings.js)
-- ---------------------------------------------------------------------------------------------------------------
create table academy.settings (
  key         text primary key check (key ~ '^[a-z][a-z0-9_.]{1,60}$'),
  value       jsonb not null,
  updated_at  timestamptz not null default now(),
  updated_by  uuid references academy.users (id) on delete set null
);

-- ---------------------------------------------------------------------------------------------------------------
-- Payment methods shown to students (configured by administrators; nothing is pre-filled)
-- ---------------------------------------------------------------------------------------------------------------
create table academy.payment_methods (
  id                 uuid primary key default gen_random_uuid(),
  kind               text not null check (kind in ('bank_transfer', 'telebirr', 'cash', 'chapa', 'other')),
  checker            text check (checker is null or checker in ('telebirr', 'cbe')), -- automatic receipt check, if any
  name_en            text not null check (length(btrim(name_en)) between 1 and 80),
  name_am            text check (name_am is null or length(name_am) <= 80),
  instructions_en    text check (instructions_en is null or length(instructions_en) <= 4000),
  instructions_am    text check (instructions_am is null or length(instructions_am) <= 4000),
  account_name       text check (account_name is null or length(account_name) <= 120),
  account_number     text check (account_number is null or length(account_number) <= 60),
  currency           char(3) not null default 'ETB' check (currency ~ '^[A-Z]{3}$'),
  requires_reference boolean not null default true,
  requires_evidence  boolean not null default false,
  is_active          boolean not null default false,
  position           int not null default 0,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create trigger payment_methods_touch before update on academy.payment_methods for each row execute function academy.touch_updated_at();

-- ---------------------------------------------------------------------------------------------------------------
-- Payments: new status set, references, evidence, verification, billing periods
-- ---------------------------------------------------------------------------------------------------------------
alter table academy.payments drop constraint if exists payments_status_check;
alter table academy.payments drop constraint if exists payments_method_check;
update academy.payments set status = case status when 'succeeded' then 'approved' when 'failed' then 'rejected' else status end;
alter table academy.payments
  add constraint payments_status_check check (status in ('pending', 'under_review', 'approved', 'rejected', 'cancelled', 'refunded')),
  add constraint payments_method_check check (method in ('manual', 'cash', 'bank_transfer', 'telebirr', 'chapa', 'other')),
  add column course_id               uuid references academy.courses (id) on delete restrict,
  add column cohort_id               uuid references academy.cohorts (id) on delete restrict,
  add column payment_method_id       uuid references academy.payment_methods (id) on delete restrict,
  add column provider_transaction_id text check (provider_transaction_id is null or provider_transaction_id ~ '^[A-Z0-9-]{4,64}$'),
  add column evidence_bucket         text,
  add column evidence_key            text,
  add column evidence_mime           text,
  add column evidence_name           text check (evidence_name is null or length(evidence_name) <= 200),
  add column submitted_at            timestamptz,
  add column verified_at             timestamptz,
  add column verified_by             uuid references academy.users (id) on delete set null,
  add column rejection_reason        text check (rejection_reason is null or length(rejection_reason) <= 1000),
  add column admin_note              text check (admin_note is null or length(admin_note) <= 4000),
  add column period_start            date,
  add column period_end              date,
  add column refunded_amount         numeric(12,2) not null default 0,
  add column check_outcome           text,
  add column check_result            jsonb,
  add column checked_at              timestamptz,
  add constraint payments_refund_le_amount check (refunded_amount >= 0 and refunded_amount <= amount),
  add constraint payments_reference_len check (provider_reference is null or length(provider_reference) between 3 and 120),
  add constraint payments_period_order check (period_end is null or period_start is null or period_end >= period_start);

update academy.payments p set course_id = e.course_id, cohort_id = e.cohort_id,
       submitted_at = coalesce(p.paid_at, p.created_at), verified_at = case when p.status = 'approved' then coalesce(p.paid_at, p.created_at) end,
       verified_by = case when p.status = 'approved' then p.recorded_by end
  from academy.enrollments e where e.id = p.enrollment_id;
alter table academy.payments alter column course_id set not null, alter column cohort_id set not null,
  alter column submitted_at set default now(), alter column submitted_at set not null;
alter table academy.payments add constraint payments_enrollment_course_fk
  foreign key (enrollment_id, course_id) references academy.enrollments (id, course_id) on delete restrict;
alter table academy.payments add constraint payments_enrollment_cohort_fk
  foreign key (enrollment_id, cohort_id) references academy.enrollments (id, cohort_id) on delete restrict;

-- A reference may only back one live payment; a rejected or cancelled attempt frees it (e.g. a typo by someone else).
drop index if exists academy.payments_provider_ref_key;
create unique index payments_live_reference_key on academy.payments (method, upper(provider_reference))
  where provider_reference is not null and status not in ('rejected', 'cancelled');
create unique index payments_live_provider_tx_key on academy.payments (method, provider_transaction_id)
  where provider_transaction_id is not null and status not in ('rejected', 'cancelled');
create unique index payments_one_open_per_enrollment on academy.payments (enrollment_id) where status in ('pending', 'under_review');
create index payments_course_idx on academy.payments (course_id, status);
create index payments_cohort_idx on academy.payments (cohort_id, status);
create index payments_user_idx on academy.payments (user_id, created_at desc);
create index payments_verified_idx on academy.payments (verified_at) where status in ('approved', 'refunded');

-- Status history, written by the trigger below (append-only for the application).
create table academy.payment_events (
  id          bigint generated always as identity primary key,
  payment_id  uuid not null references academy.payments (id) on delete restrict,
  from_status text,
  to_status   text not null,
  actor_id    uuid references academy.users (id) on delete set null,
  note        text check (note is null or length(note) <= 1000),
  created_at  timestamptz not null default now()
);
create index payment_events_payment_idx on academy.payment_events (payment_id, id);

-- The application sets "academy.actor" and optionally "academy.note" (set_config(..., true)) inside the transaction.
create function academy.payment_status_guard() returns trigger language plpgsql as $$
declare allowed text[];
begin
  if tg_op = 'INSERT' then
    insert into academy.payment_events (payment_id, from_status, to_status, actor_id, note)
    values (new.id, null, new.status, nullif(current_setting('academy.actor', true), '')::uuid, nullif(current_setting('academy.note', true), ''));
    return new;
  end if;
  if new.status is distinct from old.status then
    allowed := case old.status
      when 'pending'      then array['under_review', 'approved', 'rejected', 'cancelled']
      when 'under_review' then array['pending', 'approved', 'rejected', 'cancelled']
      when 'approved'     then array['refunded']
      else array[]::text[] end;
    if not new.status = any(allowed) then
      raise exception 'payment % cannot go from % to %', old.id, old.status, new.status using errcode = '23514';
    end if;
    if new.status = 'refunded' and new.refunded_amount < new.amount then
      raise exception 'payment % is only partly refunded', old.id using errcode = '23514';
    end if;
    insert into academy.payment_events (payment_id, from_status, to_status, actor_id, note)
    values (new.id, old.status, new.status, nullif(current_setting('academy.actor', true), '')::uuid, nullif(current_setting('academy.note', true), ''));
  end if;
  return new;
end $$;
create trigger payments_status_guard after insert or update on academy.payments for each row execute function academy.payment_status_guard();

-- Refunds (partial or full). Revenue = approved amounts - refunds.
create table academy.refunds (
  id          uuid primary key default gen_random_uuid(),
  payment_id  uuid not null references academy.payments (id) on delete restrict,
  amount      numeric(12,2) not null check (amount > 0),
  currency    char(3) not null,
  reason      text not null check (length(btrim(reason)) between 3 and 1000),
  reference   text check (reference is null or length(reference) <= 120),
  recorded_by uuid references academy.users (id) on delete set null,
  created_at  timestamptz not null default now()
);
create index refunds_payment_idx on academy.refunds (payment_id);
create index refunds_created_idx on academy.refunds (created_at);

-- Receipts: gapless numbers per year, one per approved payment.
create table academy.receipt_counters (
  year int primary key check (year between 2020 and 2200),
  last int not null default 0
);
create table academy.receipts (
  id          uuid primary key default gen_random_uuid(),
  payment_id  uuid not null unique references academy.payments (id) on delete restrict,
  number      text not null unique,
  issued_at   timestamptz not null default now(),
  issued_by   uuid references academy.users (id) on delete set null
);

-- Receipt checks (Telebirr / CBE official receipts), done by the server or by a relay in Ethiopia.
create table academy.receipt_checks (
  id           uuid primary key default gen_random_uuid(),
  payment_id   uuid not null references academy.payments (id) on delete restrict,
  provider     text not null check (provider in ('telebirr', 'cbe')),
  reference    text not null,
  status       text not null default 'queued' check (status in ('queued', 'claimed', 'done', 'failed')),
  outcome      text,
  result       jsonb,
  attempts     int not null default 0,
  requested_by uuid references academy.users (id) on delete set null,
  requested_at timestamptz not null default now(),
  claimed_at   timestamptz,
  completed_at timestamptz
);
create index receipt_checks_queue_idx on academy.receipt_checks (status, requested_at) where status in ('queued', 'claimed');
create index receipt_checks_payment_idx on academy.receipt_checks (payment_id, requested_at desc);

-- Online payment providers (Chapa, Telebirr merchant API) and their callbacks.
create table academy.provider_transactions (
  id                 uuid primary key default gen_random_uuid(),
  payment_id         uuid references academy.payments (id) on delete restrict,
  enrollment_id      uuid not null references academy.enrollments (id) on delete restrict,
  provider           text not null check (provider in ('chapa', 'telebirr')),
  tx_ref             text not null unique check (tx_ref ~ '^[A-Za-z0-9._-]{8,64}$'),
  amount             numeric(12,2) not null check (amount > 0),
  currency           char(3) not null,
  status             text not null default 'initialized' check (status in ('initialized', 'succeeded', 'failed', 'expired')),
  checkout_url       text,
  provider_reference text,
  last_error         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  verified_at        timestamptz
);
create index provider_transactions_enrollment_idx on academy.provider_transactions (enrollment_id, created_at desc);
create trigger provider_transactions_touch before update on academy.provider_transactions for each row execute function academy.touch_updated_at();

create table academy.webhook_events (
  id           bigint generated always as identity primary key,
  provider     text not null,
  event_key    text not null,
  signature_ok boolean not null,
  payload      jsonb,
  outcome      text,
  received_at  timestamptz not null default now(),
  unique (provider, event_key)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Certificates
-- ---------------------------------------------------------------------------------------------------------------
create table academy.certificate_rules (
  course_id           uuid primary key references academy.courses (id) on delete cascade,
  min_lessons_pct     int not null default 80 check (min_lessons_pct between 0 and 100),
  min_assignments_pct int not null default 80 check (min_assignments_pct between 0 and 100),
  min_exercises_pct   int not null default 0 check (min_exercises_pct between 0 and 100),
  min_attendance_pct  int not null default 75 check (min_attendance_pct between 0 and 100),
  min_score_pct       int check (min_score_pct is null or min_score_pct between 0 and 100),
  requires_approval   boolean not null default true,
  signatory_name      text check (signatory_name is null or length(signatory_name) <= 120),
  signatory_title     text check (signatory_title is null or length(signatory_title) <= 120),
  updated_at          timestamptz not null default now(),
  updated_by          uuid references academy.users (id) on delete set null
);

alter table academy.certificates drop constraint if exists certificates_enrollment_id_key;
alter table academy.certificates
  add column cohort_id       uuid references academy.cohorts (id) on delete restrict,
  add column student_name    text,
  add column course_title    text,
  add column completed_on    date,
  add column signatory_name  text,
  add column signatory_title text,
  add column revoked_by      uuid references academy.users (id) on delete set null,
  add column evidence        jsonb not null default '{}',
  add constraint certificates_code_format check (verification_code ~ '^[A-Za-z0-9_-]{16,64}$'),
  add constraint certificates_revocation check ((revoked_at is null) = (revocation_reason is null));
create unique index certificates_one_valid_per_enrollment on academy.certificates (enrollment_id) where revoked_at is null;
create index certificates_user_idx on academy.certificates (user_id);
create index certificates_course_idx on academy.certificates (course_id, issued_at desc);

create table academy.certificate_events (
  id             bigint generated always as identity primary key,
  certificate_id uuid not null references academy.certificates (id) on delete restrict,
  action         text not null check (action in ('issued', 'revoked')),
  actor_id       uuid references academy.users (id) on delete set null,
  note           text check (note is null or length(note) <= 1000),
  created_at     timestamptz not null default now()
);
create index certificate_events_cert_idx on academy.certificate_events (certificate_id, id);

-- ---------------------------------------------------------------------------------------------------------------
-- Email delivery log and notification preferences
-- ---------------------------------------------------------------------------------------------------------------
create table academy.email_log (
  id              bigint generated always as identity primary key,
  category        text not null check (category in ('security', 'account', 'enrollment', 'payment', 'learning', 'reminder', 'announcement', 'certificate', 'staff')),
  template        text,
  to_email        text not null,
  user_id         uuid references academy.users (id) on delete set null,
  subject         text not null,
  -- Bodies are kept only until the message is sent (for retries) and never for security emails (they carry links).
  body_text       text,
  body_html       text,
  dedupe_key      text unique,
  status          text not null default 'queued' check (status in ('queued', 'sent', 'failed', 'skipped')),
  error           text,
  provider_id     text,
  attempts        int not null default 0,
  created_at      timestamptz not null default now(),
  last_attempt_at timestamptz,
  sent_at         timestamptz
);
create index email_log_status_idx on academy.email_log (status, created_at) where status in ('queued', 'failed');
create index email_log_created_idx on academy.email_log (created_at desc);
create index email_log_user_idx on academy.email_log (user_id, created_at desc);

create table academy.notification_preferences (
  user_id             uuid primary key references academy.users (id) on delete cascade,
  email_learning      boolean not null default true,   -- new lessons, assignments, grades, feedback
  email_reminders     boolean not null default true,   -- deadlines, classes, payment due
  email_announcements boolean not null default true,
  updated_at          timestamptz not null default now()
);

-- ---------------------------------------------------------------------------------------------------------------
-- Indexes for analytics
-- ---------------------------------------------------------------------------------------------------------------
create index if not exists enrollments_created_idx on academy.enrollments (created_at);
create index if not exists users_created_idx on academy.users (created_at);
create index if not exists enrollment_events_to_idx on academy.enrollment_events (to_status, created_at);

-- ---------------------------------------------------------------------------------------------------------------
-- Privileges and Row Level Security
-- ---------------------------------------------------------------------------------------------------------------
grant select, insert, update         on academy.settings                 to academy_app;
grant select, insert, update, delete on academy.payment_methods          to academy_app;
-- Payments: amount, currency, student, enrollment, course and cohort are fixed once written.
grant update (status, provider_reference, provider_transaction_id, verified_at, verified_by, rejection_reason, admin_note,
              refunded_amount, check_outcome, check_result, checked_at, paid_at, metadata, updated_at)
  on academy.payments to academy_app;
grant select, insert                 on academy.payment_events           to academy_app; -- append-only
grant select, insert                 on academy.refunds                  to academy_app; -- append-only
grant select, insert, update         on academy.receipt_counters         to academy_app;
grant select, insert                 on academy.receipts                 to academy_app;
grant select, insert, update         on academy.receipt_checks           to academy_app;
grant select, insert, update         on academy.provider_transactions    to academy_app;
grant select, insert, update         on academy.webhook_events           to academy_app;
grant select, insert, update         on academy.certificate_rules        to academy_app;
grant insert                         on academy.certificates             to academy_app;
grant update (revoked_at, revocation_reason, revoked_by) on academy.certificates to academy_app;
grant select, insert                 on academy.certificate_events       to academy_app; -- append-only
grant select, insert, update         on academy.email_log                to academy_app;
grant select, insert, update         on academy.notification_preferences to academy_app;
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

do $$
declare bad text;
begin
  select string_agg(c.relname, ', ') into bad from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'academy' and c.relkind = 'r' and not c.relrowsecurity;
  if bad is not null then raise exception 'Row Level Security is not enabled on: %', bad; end if;
  select string_agg(distinct table_name || ' -> ' || grantee, ', ') into bad from information_schema.role_table_grants
   where table_schema = 'academy' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC');
  if bad is not null then raise exception 'API roles still hold table privileges: %', bad; end if;
  -- Financial history must stay append-only for the application role.
  select string_agg(table_name || ':' || privilege_type, ', ') into bad from information_schema.role_table_grants
   where table_schema = 'academy' and grantee = 'academy_app' and privilege_type in ('UPDATE', 'DELETE')
     and table_name in ('payment_events', 'refunds', 'receipts', 'certificate_events', 'audit_log');
  if bad is not null then raise exception 'History tables must be append-only: %', bad; end if;
end $$;

insert into academy.schema_migrations (version, name) values ('0005', 'business');

commit;
