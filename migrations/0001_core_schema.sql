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
