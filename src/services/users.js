'use strict';
const db = require('../db');
const { badRequest, conflict, notFound } = require('../lib/errors');
const { destroyAllSessions } = require('./auth');

const ROLES = ['student', 'instructor', 'admin'];

async function list({ q = '', role = '', status = '', page = 1, perPage = 30 } = {}) {
  const params = [], where = [];
  if (q) { params.push(`%${q.replace(/[\\%_]/g, m => `\\${m}`)}%`); where.push(`(u.full_name ilike $${params.length} or u.email ilike $${params.length} or u.phone ilike $${params.length})`); }
  if (role) { params.push(role); where.push(`exists (select 1 from academy.user_roles r where r.user_id = u.id and r.role = $${params.length})`); }
  if (status) { params.push(status); where.push(`u.status = $${params.length}`); }
  params.push(perPage + 1, (page - 1) * perPage);
  return db.many(
    `select u.id, u.email, u.full_name, u.phone, u.status, u.email_verified_at, u.created_at, u.last_login_at,
            coalesce((select array_agg(r.role order by r.role) from academy.user_roles r where r.user_id = u.id), '{}') as roles
       from academy.users u ${where.length ? `where ${where.join(' and ')}` : ''}
      order by u.created_at desc limit $${params.length - 1} offset $${params.length}`, params);
}

async function get(id) {
  const u = await db.one(
    `select u.id, u.email, u.full_name, u.phone, u.status, u.locale, u.email_verified_at, u.created_at, u.last_login_at,
            coalesce((select array_agg(r.role order by r.role) from academy.user_roles r where r.user_id = u.id), '{}') as roles
       from academy.users u where u.id = $1`, [id]);
  if (!u) throw notFound();
  u.student = await db.one(`select * from academy.student_profiles where user_id = $1`, [id]);
  u.instructor = await db.one(`select * from academy.instructor_profiles where user_id = $1`, [id]);
  return u;
}

const instructors = () => db.many(
  `select u.id, u.full_name, u.email from academy.users u join academy.user_roles r on r.user_id = u.id and r.role = 'instructor'
    where u.status = 'active' order by u.full_name`);

async function setStatus(q, actor, id, status) {
  if (actor.id === id) throw badRequest('admin.users.not_self');
  const row = await q.one(`update academy.users set status = $2 where id = $1 returning id`, [id, status]);
  if (!row) throw notFound();
  if (status === 'suspended') await destroyAllSessions(id, q); // a suspended account is signed out everywhere at once
}

async function setRole(q, actor, id, role, grant) {
  if (!ROLES.includes(role)) throw badRequest('validation.invalid');
  if (!grant && role === 'admin') {
    if (actor.id === id) throw badRequest('admin.users.not_self');
    await q.query(`lock table academy.user_roles in share row exclusive mode`); // serialise "last administrator" checks
    const n = (await q.one(`select count(*)::int as n from academy.user_roles r join academy.users u on u.id = r.user_id
      where r.role = 'admin' and u.status = 'active'`)).n;
    if (n <= 1) throw conflict('admin.users.last_admin');
  }
  if (grant) {
    await q.query(`insert into academy.user_roles (user_id, role, granted_by) values ($1, $2, $3) on conflict do nothing`, [id, role, actor.id]);
    if (role === 'instructor') await q.query(`insert into academy.instructor_profiles (user_id) values ($1) on conflict do nothing`, [id]);
    if (role === 'student') await q.query(`insert into academy.student_profiles (user_id) values ($1) on conflict do nothing`, [id]);
  } else {
    await q.query(`delete from academy.user_roles where user_id = $1 and role = $2`, [id, role]);
    if (role === 'instructor') {
      await q.query(`delete from academy.course_instructors where user_id = $1`, [id]);
      await q.query(`delete from academy.cohort_instructors where user_id = $1`, [id]);
    }
  }
}

async function updateAccount(id, v) {
  await db.query(`update academy.users set full_name = $2, phone = $3, locale = $4 where id = $1`, [id, v.full_name, v.phone, v.locale]);
}
async function updateStudentProfile(id, v) {
  await db.query(
    `insert into academy.student_profiles (user_id, city, country, education_level, occupation) values ($1, $2, $3, $4, $5)
     on conflict (user_id) do update set city = excluded.city, country = excluded.country, education_level = excluded.education_level,
       occupation = excluded.occupation`, [id, v.city, v.country, v.education_level, v.occupation]);
}
async function updateInstructorProfile(id, v, { allowPublish }) {
  await db.query(
    `insert into academy.instructor_profiles (user_id, headline_en, headline_am, bio_en, bio_am, photo_url, is_public, position)
     values ($1, $2, $3, $4, $5, $6, coalesce($7, false), coalesce($8, 0))
     on conflict (user_id) do update set headline_en = excluded.headline_en, headline_am = excluded.headline_am, bio_en = excluded.bio_en,
       bio_am = excluded.bio_am, photo_url = excluded.photo_url,
       is_public = coalesce($7, academy.instructor_profiles.is_public), position = coalesce($8, academy.instructor_profiles.position)`,
    [id, v.headline_en, v.headline_am, v.bio_en, v.bio_am, v.photo_url, allowPublish ? v.is_public : null, allowPublish ? v.position : null]);
}

// Public instructor profiles (homepage and about page). Only profiles an administrator has published appear.
const publicInstructors = () => db.many(
  `select u.id, u.full_name, ip.headline_en, ip.headline_am, ip.bio_en, ip.bio_am, ip.photo_url
     from academy.instructor_profiles ip join academy.users u on u.id = ip.user_id
     join academy.user_roles r on r.user_id = u.id and r.role = 'instructor'
    where ip.is_public and u.status = 'active' order by ip.position, u.full_name`);

module.exports = { list, get, instructors, setStatus, setRole, updateAccount, updateStudentProfile, updateInstructorProfile, publicInstructors, ROLES };
