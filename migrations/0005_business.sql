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
