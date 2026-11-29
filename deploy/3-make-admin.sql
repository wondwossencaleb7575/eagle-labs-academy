-- Run AFTER you registered your own account on the deployed site (Register page), in the Supabase SQL Editor.
-- Replace the email address, then Run. It marks your email as verified and gives your account the admin role.
update academy.users set email_verified_at = coalesce(email_verified_at, now()) where email = lower('you@example.com');
insert into academy.user_roles (user_id, role)
select id, 'admin' from academy.users where email = lower('you@example.com')
on conflict do nothing;
-- Check: this should show your account with the admin role.
select u.email, r.role from academy.users u join academy.user_roles r on r.user_id = u.id where u.email = lower('you@example.com');
