'use strict';
const db = require('../db');
const { notFound } = require('../lib/errors');

// FAQs (course_id null = general)
const generalFaqs = ({ publishedOnly = true, limit = 100 } = {}) => db.many(
  `select * from academy.faqs where course_id is null ${publishedOnly ? 'and is_published' : ''} order by position, created_at limit $1`, [limit]);
const allFaqs = () => db.many(
  `select f.*, en.title as course_title from academy.faqs f
     left join academy.course_translations en on en.course_id = f.course_id and en.locale = 'en'
    order by f.course_id nulls first, f.position, f.created_at`);
async function saveFaq(id, v) {
  const args = [v.course_id, v.position ?? 0, v.question_en, v.answer_en, v.question_am, v.answer_am, v.is_published];
  if (id) {
    const row = await db.one(`update academy.faqs set course_id = $2, position = $3, question_en = $4, answer_en = $5, question_am = $6,
      answer_am = $7, is_published = $8 where id = $1 returning id`, [id, ...args]);
    if (!row) throw notFound();
    return id;
  }
  return (await db.one(`insert into academy.faqs (course_id, position, question_en, answer_en, question_am, answer_am, is_published)
    values ($1, $2, $3, $4, $5, $6, $7) returning id`, args)).id;
}
const getFaq = id => db.one(`select * from academy.faqs where id = $1`, [id]);
const deleteFaq = id => db.query(`delete from academy.faqs where id = $1`, [id]);

// Editable pages (privacy, terms). Falls back to English when there is no translation.
async function page(slug, locale) {
  const rows = await db.many(`select * from academy.pages where slug = $1 and locale in ('en', $2)`, [slug, locale]);
  const own = rows.find(r => r.locale === locale);
  const en = rows.find(r => r.locale === 'en');
  return own ? { ...own, fallback: false } : en ? { ...en, fallback: locale !== 'en' } : null;
}
const pageVersions = slug => db.many(`select * from academy.pages where slug = $1`, [slug]);
async function savePage(slug, locale, v, userId) {
  if (!v.title) return false; // an empty Amharic form is simply not saved; the English version keeps showing
  await db.query(
    `insert into academy.pages (slug, locale, title, body, updated_by) values ($1, $2, $3, $4, $5)
     on conflict (slug, locale) do update set title = excluded.title, body = excluded.body, updated_by = excluded.updated_by`,
    [slug, locale, v.title, v.body, userId]);
  return true;
}

// Turns stored page text into blocks for the template: "## " starts a heading, blank lines separate paragraphs.
// Output is rendered with escaping, so stored text can never inject markup.
function blocks(body) {
  return String(body || '').split(/\n{2,}/).map(chunk => chunk.trim()).filter(Boolean).flatMap(chunk => {
    const lines = chunk.split('\n');
    const out = [];
    let para = [];
    for (const line of lines) {
      if (line.startsWith('## ')) { if (para.length) { out.push({ type: 'p', text: para.join(' ') }); para = []; } out.push({ type: 'h', text: line.slice(3).trim() }); }
      else para.push(line.trim());
    }
    if (para.length) out.push({ type: 'p', text: para.join(' ') });
    return out;
  });
}

// Contact messages
const createMessage = v => db.one(
  `insert into academy.contact_messages (user_id, name, email, phone, topic, message, locale) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
  [v.user_id, v.name, v.email, v.phone, v.topic, v.message, v.locale]);
const messages = ({ status = '' } = {}) => db.many(
  `select * from academy.contact_messages ${status ? 'where status = $1' : ''} order by created_at desc limit 200`, status ? [status] : []);
const setMessageStatus = (id, status) => db.query(`update academy.contact_messages set status = $2 where id = $1`, [id, status]);

module.exports = { generalFaqs, allFaqs, saveFaq, getFaq, deleteFaq, page, pageVersions, savePage, blocks, createMessage, messages, setMessageStatus };
