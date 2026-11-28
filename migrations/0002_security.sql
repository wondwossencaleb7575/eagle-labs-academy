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
