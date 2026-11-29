-- Run AFTER 1-database-setup.sql, in the Supabase SQL Editor.
-- Gives the restricted application role ("academy_app") its password. Choose a long random password
-- (for example from a password manager, 32+ letters and digits, no quotes), put it between the quotes below, and Run.
-- You will paste the same password into Vercel as part of DATABASE_URL. Do not save this file with the password in it.
alter role academy_app with password 'REPLACE_WITH_A_LONG_RANDOM_PASSWORD';
