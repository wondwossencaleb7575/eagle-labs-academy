'use strict';
// Who may do what with learning content. Every learning route goes through these checks on the server.
//
//   Students:    see a course's PUBLISHED content only through an enrollment with status 'active' or 'completed'.
//   Instructors: manage content of courses they are assigned to (course_instructors); teach (sessions, attendance,
//                grading, announcements) the cohorts they are assigned to, or every cohort of a course they teach.
//   Admins:      everything.
const db = require('../db');
const { forbidden, notFound } = require('../lib/errors');

const LEARNING_STATUSES = ['active', 'completed'];
const isAdmin = user => Boolean(user && user.roles.includes('admin'));

// The student's enrollment that grants access to a course, or null.
const learningEnrollment = (userId, courseId, q = db) => q.one(
  `select e.*, co.name as cohort_name, co.timezone, co.starts_on, co.ends_on
     from academy.enrollments e join academy.cohorts co on co.id = e.cohort_id
    where e.user_id = $1 and e.course_id = $2 and e.status = any($3) order by e.created_at desc limit 1`,
  [userId, courseId, LEARNING_STATUSES]);

// All courses a student may currently learn in.
const learningEnrollments = userId => db.many(
  `select e.id as enrollment_id, e.status, e.cohort_id, e.course_id, c.slug, c.cover_image_url, co.name as cohort_name,
          en.title as title_en, coalesce(nullif(am.title, ''), en.title) as title_am
     from academy.enrollments e
     join academy.courses c on c.id = e.course_id
     join academy.cohorts co on co.id = e.cohort_id
     left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
     left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'
    where e.user_id = $1 and e.status = any($2) order by e.status, e.updated_at desc`,
  [userId, LEARNING_STATUSES]);

async function canManageCourse(user, courseId) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (!user.roles.includes('instructor')) return false;
  return Boolean(await db.one(`select 1 as ok from academy.course_instructors where course_id = $1 and user_id = $2`, [courseId, user.id]));
}

async function canTeachCohort(user, cohortId) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (!user.roles.includes('instructor')) return false;
  return Boolean(await db.one(
    `select 1 as ok from academy.cohorts co
      where co.id = $1 and (exists (select 1 from academy.cohort_instructors ci where ci.cohort_id = co.id and ci.user_id = $2)
                         or exists (select 1 from academy.course_instructors ci where ci.course_id = co.course_id and ci.user_id = $2))`,
    [cohortId, user.id]));
}

async function requireCourseManager(user, courseId) {
  if (!(await canManageCourse(user, courseId))) throw forbidden();
}
async function requireCohortTeacher(user, cohortId) {
  if (!(await canTeachCohort(user, cohortId))) throw forbidden();
}

// Courses an instructor manages (admins: all non-archived courses).
function managedCourses(user) {
  const base = `select c.id, c.slug, c.status, c.delivery_mode, c.cover_image_url, en.title as title_en, coalesce(nullif(am.title, ''), en.title) as title_am
                  from academy.courses c
                  left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
                  left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'`;
  if (isAdmin(user)) return db.many(`${base} where c.status <> 'archived' order by c.position, en.title`);
  return db.many(`${base} join academy.course_instructors ci on ci.course_id = c.id and ci.user_id = $1 order by c.position, en.title`, [user.id]);
}

// Cohort ids an instructor teaches (admins: all live cohorts).
async function taughtCohortIds(user) {
  if (isAdmin(user)) return (await db.many(`select id from academy.cohorts where status <> 'cancelled'`)).map(r => r.id);
  return (await db.many(
    `select co.id from academy.cohorts co where co.status <> 'cancelled' and (
        exists (select 1 from academy.cohort_instructors x where x.cohort_id = co.id and x.user_id = $1)
     or exists (select 1 from academy.course_instructors y where y.course_id = co.course_id and y.user_id = $1))`, [user.id])).map(r => r.id);
}

async function courseBySlug(slug) {
  if (!/^[a-z0-9-]{1,80}$/.test(String(slug))) throw notFound();
  const c = await db.one(
    `select c.*, en.title as title_en, coalesce(nullif(am.title, ''), en.title) as title_am
       from academy.courses c
       left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
       left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'
      where c.slug = $1`, [slug]);
  if (!c) throw notFound();
  return c;
}

module.exports = {
  LEARNING_STATUSES, isAdmin, learningEnrollment, learningEnrollments, canManageCourse, canTeachCohort,
  requireCourseManager, requireCohortTeacher, managedCourses, taughtCohortIds, courseBySlug,
};
