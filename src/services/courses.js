'use strict';
const db = require('../db');
const { badRequest, conflict, notFound } = require('../lib/errors');

// Seats are held only by decided, paying-or-paid enrollments. Pending applications do not block other applicants.
const SEAT_STATUSES = `('approved', 'active', 'completed')`;
const TEXT_FIELDS = ['title', 'subtitle', 'summary', 'description', 'audience', 'outcome'];

const likeEscape = s => s.replace(/[\\%_]/g, m => `\\${m}`);

// Merge an Amharic translation row over the English one, field by field.
function localize(en, am, locale) {
  const out = { ...(en || {}) };
  if (locale === 'am' && am) {
    for (const f of TEXT_FIELDS) if (am[f]) out[f] = am[f];
    if (Array.isArray(am.objectives) && am.objectives.length) out.objectives = am.objectives;
    if (Array.isArray(am.prerequisites) && am.prerequisites.length) out.prerequisites = am.prerequisites;
  }
  out.objectives ||= [];
  out.prerequisites ||= [];
  return out;
}

const CARD_SELECT = `
  select c.id, c.slug, c.level, c.delivery_mode, c.duration_weeks, c.session_count, c.schedule_days, c.languages,
         c.cover_image_url, c.is_featured, c.position, c.currency,
         cat.slug as category_slug, cat.name_en as category_name_en, cat.name_am as category_name_am,
         coalesce(nullif(am.title, ''), en.title) as title_l, en.title as title_en,
         coalesce(nullif(am.summary, ''), en.summary) as summary_l,
         (select p.amount from academy.course_price_plans p where p.course_id = c.id and p.kind = 'monthly' and p.is_active) as monthly_price,
         (select p.amount from academy.course_price_plans p where p.course_id = c.id and p.kind = 'full_course' and p.is_active) as full_price,
         (select p.months from academy.course_price_plans p where p.course_id = c.id and p.kind = 'full_course' and p.is_active) as full_months,
         nxt.starts_on as next_start, nxt.id is not null as has_open_cohort
    from academy.courses c
    join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
    left join academy.course_translations am on am.course_id = c.id and am.locale = $1
    left join academy.course_categories cat on cat.id = c.category_id
    left join lateral (
      select co.id, co.starts_on from academy.cohorts co
       where co.course_id = c.id and co.enrollment_status = 'open' and co.status in ('planned', 'active')
         and (co.enrollment_deadline is null or co.enrollment_deadline >= (now() at time zone co.timezone)::date)
       order by co.starts_on nulls last limit 1
    ) nxt on true`;

async function listPublished({ locale = 'en', q = '', category = '', delivery = '', language = '', featured = false } = {}) {
  const params = [locale === 'am' ? 'am' : 'en'];
  const where = [`c.status = 'published'`];
  if (q) {
    params.push(`%${likeEscape(q.slice(0, 80))}%`);
    const n = params.length;
    where.push(`(en.title ilike $${n} or en.summary ilike $${n} or am.title ilike $${n} or am.summary ilike $${n} or cat.name_en ilike $${n} or cat.name_am ilike $${n})`);
  }
  if (category) { params.push(category); where.push(`cat.slug = $${params.length}`); }
  if (delivery) { params.push(delivery); where.push(`c.delivery_mode = $${params.length}`); }
  if (language) { params.push(language); where.push(`$${params.length} = any(c.languages)`); }
  if (featured) where.push('c.is_featured');
  return db.many(`${CARD_SELECT} where ${where.join(' and ')} order by c.position, en.title`, params);
}

const listCategories = () => db.many(`select * from academy.course_categories order by position, name_en`);
const listCategoriesInUse = () => db.many(
  `select cat.* from academy.course_categories cat
    where exists (select 1 from academy.courses c where c.category_id = cat.id and c.status = 'published')
    order by cat.position, cat.name_en`,
);

async function cohortsFor(courseIds, { publicOnly }) {
  if (!courseIds.length) return [];
  const cohorts = await db.many(
    `select co.*, (select count(*) from academy.enrollments e where e.cohort_id = co.id and e.status in ${SEAT_STATUSES})::int as seats_taken,
            (co.enrollment_deadline is not null and co.enrollment_deadline < (now() at time zone co.timezone)::date) as deadline_passed
       from academy.cohorts co
      where co.course_id = any($1::uuid[]) ${publicOnly ? `and co.status in ('planned', 'active')` : ''}
      order by co.starts_on nulls last, co.created_at`,
    [courseIds],
  );
  if (!cohorts.length) return cohorts;
  const ids = cohorts.map(c => c.id);
  const slots = await db.many(`select * from academy.cohort_schedule_slots where cohort_id = any($1::uuid[]) order by weekday, start_time`, [ids]);
  const instructors = await db.many(
    `select ci.cohort_id, ci.role, u.id, u.full_name from academy.cohort_instructors ci join academy.users u on u.id = ci.user_id
      where ci.cohort_id = any($1::uuid[]) order by ci.role, u.full_name`, [ids]);
  for (const c of cohorts) {
    c.slots = slots.filter(s => s.cohort_id === c.id);
    c.instructors = instructors.filter(i => i.cohort_id === c.id);
    c.seats_left = Math.max(0, c.capacity - c.seats_taken);
    c.is_full = c.seats_left === 0;
    c.accepting = c.enrollment_status === 'open' && ['planned', 'active'].includes(c.status) && !c.deadline_passed && !c.is_full;
  }
  return cohorts;
}

async function getPublishedBySlug(slug, locale = 'en') {
  const course = await db.one(
    `select c.*, cat.slug as category_slug, cat.name_en as category_name_en, cat.name_am as category_name_am
       from academy.courses c left join academy.course_categories cat on cat.id = c.category_id
      where c.slug = $1 and c.status = 'published'`, [slug]);
  if (!course) return null;
  return hydrate(course, locale, { publicOnly: true });
}

async function hydrate(course, locale, { publicOnly }) {
  const [translations, modules, plans, instructors, cohorts, faqs] = await Promise.all([
    db.many(`select * from academy.course_translations where course_id = $1`, [course.id]),
    db.many(`select * from academy.course_modules where course_id = $1 order by position`, [course.id]),
    db.many(`select * from academy.course_price_plans where course_id = $1 ${publicOnly ? 'and is_active' : ''} order by kind desc`, [course.id]),
    db.many(
      `select u.id, u.full_name, ci.role, ip.headline_en, ip.headline_am, ip.bio_en, ip.bio_am, ip.photo_url, coalesce(ip.is_public, false) as is_public
         from academy.course_instructors ci join academy.users u on u.id = ci.user_id
         left join academy.instructor_profiles ip on ip.user_id = u.id
        where ci.course_id = $1 ${publicOnly ? `and u.status = 'active'` : ''} order by ci.role, u.full_name`, [course.id]),
    cohortsFor([course.id], { publicOnly }),
    db.many(`select * from academy.faqs where course_id = $1 ${publicOnly ? 'and is_published' : ''} order by position, created_at`, [course.id]),
  ]);
  const en = translations.find(t => t.locale === 'en');
  const am = translations.find(t => t.locale === 'am');
  return { ...course, content: localize(en, am, locale), translations: { en, am }, modules, plans, instructors, cohorts, faqs };
}

// ---------------------------------------------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------------------------------------------
async function adminList({ status = '' } = {}) {
  const params = [];
  let where = '';
  if (status) { params.push(status); where = 'where c.status = $1'; }
  return db.many(
    `select c.id, c.slug, c.status, c.delivery_mode, c.position, c.is_featured, c.updated_at, en.title,
            cat.name_en as category_name,
            (select count(*) from academy.cohorts co where co.course_id = c.id and co.status in ('planned', 'active'))::int as live_cohorts,
            (select count(*) from academy.enrollments e where e.course_id = c.id and e.status in ('submitted', 'info_requested'))::int as pending
       from academy.courses c
       left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
       left join academy.course_categories cat on cat.id = c.category_id
       ${where}
      order by case c.status when 'published' then 0 when 'draft' then 1 else 2 end, c.position, en.title`, params);
}

async function adminGet(id) {
  const course = await db.one(`select * from academy.courses where id = $1`, [id]);
  if (!course) throw notFound();
  return hydrate(course, 'en', { publicOnly: false });
}

// `v` is a validated form (see routes/admin/courses.js).
async function save(q, id, v, userId) {
  const fields = [v.slug, v.category_id, v.level, v.delivery_mode, v.duration_weeks, v.session_count, v.schedule_days,
    v.languages, v.cover_image_url, v.is_featured, v.position ?? 0];
  let courseId = id;
  try {
    if (id) {
      const row = await q.one(
        `update academy.courses set slug = $2, category_id = $3, level = $4, delivery_mode = $5, duration_weeks = $6, session_count = $7,
                schedule_days = $8, languages = $9, cover_image_url = $10, is_featured = $11, position = $12
          where id = $1 returning id`, [id, ...fields]);
      if (!row) throw notFound();
    } else {
      courseId = (await q.one(
        `insert into academy.courses (slug, category_id, level, delivery_mode, duration_weeks, session_count, schedule_days, languages,
                                      cover_image_url, is_featured, position, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`, [...fields, userId])).id;
    }
  } catch (err) {
    if (err.code === '23505') throw conflict('admin.courses.slug_taken');
    throw err;
  }

  for (const locale of ['en', 'am']) {
    const tr = v.translations[locale];
    if (!tr.title) { // an empty Amharic title means "no Amharic version yet": English is shown instead
      if (locale === 'am') await q.query(`delete from academy.course_translations where course_id = $1 and locale = 'am'`, [courseId]);
      continue;
    }
    await q.query(
      `insert into academy.course_translations (course_id, locale, title, subtitle, summary, description, audience, outcome, objectives, prerequisites)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (course_id, locale) do update set title = excluded.title, subtitle = excluded.subtitle, summary = excluded.summary,
         description = excluded.description, audience = excluded.audience, outcome = excluded.outcome,
         objectives = excluded.objectives, prerequisites = excluded.prerequisites, updated_at = now()`,
      [courseId, locale, tr.title, tr.subtitle, tr.summary, tr.description, tr.audience, tr.outcome,
        JSON.stringify(tr.objectives), JSON.stringify(tr.prerequisites)]);
  }

  // Price plans: an empty amount switches the plan off (the row is kept, because applications refer to it).
  for (const plan of v.plans) {
    if (plan.amount == null) {
      await q.query(`update academy.course_price_plans set is_active = false where course_id = $1 and kind = $2`, [courseId, plan.kind]);
    } else {
      await q.query(
        `insert into academy.course_price_plans (course_id, kind, amount, currency, months, is_active) values ($1, $2, $3, 'ETB', $4, true)
         on conflict (course_id, kind) do update set amount = excluded.amount, months = excluded.months, is_active = true`,
        [courseId, plan.kind, plan.amount, plan.months]);
    }
  }

  // Curriculum: matched by position so module ids stay stable (Phase 2 lessons will hang off them).
  const existing = await q.many(`select id, position from academy.course_modules where course_id = $1 order by position`, [courseId]);
  for (const [i, m] of v.modules.entries()) {
    const pos = i + 1, have = existing.find(e => e.position === pos);
    if (have) {
      await q.query(`update academy.course_modules set title_en = $2, summary_en = $3, title_am = $4, summary_am = $5 where id = $1`,
        [have.id, m.title_en, m.summary_en, m.title_am, m.summary_am]);
    } else {
      await q.query(`insert into academy.course_modules (course_id, position, title_en, summary_en, title_am, summary_am) values ($1, $2, $3, $4, $5, $6)`,
        [courseId, pos, m.title_en, m.summary_en, m.title_am, m.summary_am]);
    }
  }
  await q.query(`delete from academy.course_modules where course_id = $1 and position > $2`, [courseId, v.modules.length]);
  return courseId;
}

async function setStatus(q, id, status) {
  const course = await q.one(`select c.id, c.status, en.title, en.summary from academy.courses c
    left join academy.course_translations en on en.course_id = c.id and en.locale = 'en' where c.id = $1 for update of c`, [id]);
  if (!course) throw notFound();
  if (status === 'published' && (!course.title || !course.summary)) throw badRequest('admin.courses.publish_incomplete');
  await q.query(
    `update academy.courses set status = $2,
            published_at = case when $2 = 'published' then coalesce(published_at, now()) else published_at end,
            archived_at = case when $2 = 'archived' then now() else null end
      where id = $1`, [id, status]);
  return course.status;
}

async function setInstructors(q, courseId, entries) {
  await q.query(`delete from academy.course_instructors where course_id = $1`, [courseId]);
  for (const e of entries) {
    const ok = await q.one(`select 1 from academy.user_roles where user_id = $1 and role = 'instructor'`, [e.userId]);
    if (!ok) throw badRequest('admin.not_an_instructor');
    await q.query(`insert into academy.course_instructors (course_id, user_id, role) values ($1, $2, $3)`, [courseId, e.userId, e.role]);
  }
}

// Categories
async function saveCategory(id, v) {
  try {
    if (id) {
      const row = await db.one(`update academy.course_categories set slug = $2, name_en = $3, name_am = $4, position = $5 where id = $1 returning id`,
        [id, v.slug, v.name_en, v.name_am, v.position ?? 0]);
      if (!row) throw notFound();
      return row.id;
    }
    return (await db.one(`insert into academy.course_categories (slug, name_en, name_am, position) values ($1, $2, $3, $4) returning id`,
      [v.slug, v.name_en, v.name_am, v.position ?? 0])).id;
  } catch (err) {
    if (err.code === '23505') throw conflict('admin.categories.slug_taken');
    throw err;
  }
}
const deleteCategory = id => db.query(`delete from academy.course_categories where id = $1`, [id]); // courses keep existing, uncategorised

module.exports = {
  listPublished, listCategories, listCategoriesInUse, getPublishedBySlug, cohortsFor, adminList, adminGet, save, setStatus,
  setInstructors, saveCategory, deleteCategory, localize, SEAT_STATUSES,
};
