'use strict';
const express = require('express');
const config = require('../config');
const courses = require('../services/courses');
const content = require('../services/content');
const users = require('../services/users');
const enrollments = require('../services/enrollments');
const mailer = require('../services/mailer');
const ratelimit = require('../services/ratelimit');
const { Form, clean } = require('../lib/validate');
const { notFound } = require('../lib/errors');
const { ipHash } = require('../lib/crypto');

const router = express.Router();
const DELIVERY = ['online', 'in_person', 'hybrid'];
const LANGS = ['en', 'am'];

// Facts shown on the homepage are derived from the live catalog, never typed in by hand.
function catalogFacts(list) {
  return {
    courses: list.length,
    modes: [...new Set(list.map(c => c.delivery_mode))],
    languages: [...new Set(list.flatMap(c => c.languages))],
    beginner: list.length > 0 && list.every(c => c.level === 'beginner'),
    open: list.filter(c => c.has_open_cohort).length,
  };
}

router.get('/', async (req, res) => {
  const [all, faqs, instructors] = await Promise.all([
    courses.listPublished({ locale: req.lang }),
    content.generalFaqs({ limit: 5 }),
    users.publicInstructors(),
  ]);
  const featured = all.filter(c => c.is_featured);
  res.page('pages/home', {
    title: null,
    featured: (featured.length ? featured : all).slice(0, 6),
    facts: catalogFacts(all),
    faqs,
    instructors,
    nav: 'home',
  });
});

router.get('/about', async (req, res) => {
  const [all, instructors] = await Promise.all([courses.listPublished({ locale: req.lang }), users.publicInstructors()]);
  res.page('pages/about', { title: res.locals.t('about.title'), facts: catalogFacts(all), instructors, nav: 'about' });
});

router.get('/courses', async (req, res) => {
  const filters = {
    q: clean(req.query.q).slice(0, 80),
    category: /^[a-z0-9-]{1,60}$/.test(req.query.category || '') ? req.query.category : '',
    delivery: DELIVERY.includes(req.query.delivery) ? req.query.delivery : '',
    language: LANGS.includes(req.query.language) ? req.query.language : '',
  };
  const [list, categories] = await Promise.all([courses.listPublished({ locale: req.lang, ...filters }), courses.listCategoriesInUse()]);
  res.page('pages/courses', {
    title: res.locals.t('catalog.title'), list, categories, filters, nav: 'courses',
    filtered: Boolean(filters.q || filters.category || filters.delivery || filters.language),
  });
});

router.get('/courses/:slug', async (req, res) => {
  if (!/^[a-z0-9-]{1,80}$/.test(req.params.slug)) throw notFound();
  const course = await courses.getPublishedBySlug(req.params.slug, req.lang);
  if (!course) throw notFound('errors.course_not_found');
  const mine = req.user ? await enrollments.openForCourse(req.user.id, course.id) : [];
  res.page('pages/course', {
    title: course.content.title, description: course.content.summary, course, mine, nav: 'courses',
  });
});

router.get('/faq', async (req, res) => {
  res.page('pages/faq', { title: res.locals.t('faq.title'), faqs: await content.generalFaqs(), nav: 'faq' });
});

const TOPICS = ['general', 'courses', 'enrollment', 'partnership', 'other'];
router.get('/contact', (req, res) => {
  const values = req.user ? { name: req.user.full_name, email: req.user.email, phone: req.user.phone } : {};
  if (TOPICS.includes(req.query.topic)) values.topic = req.query.topic;
  res.page('pages/contact', { title: res.locals.t('contact.title'), form: { values, errors: {} }, topics: TOPICS, nav: 'contact' });
});

router.post('/contact', async (req, res) => {
  const f = new Form(req.body);
  f.text('name', { required: true, max: 120 });
  f.email('email');
  f.phone('phone');
  f.oneOf('topic', TOPICS, { fallback: 'general' });
  f.text('message', { required: true, min: 10, max: 4000, multiline: true });
  if (clean(req.body.website)) return res.redirect(303, res.locals.href('/contact?sent=1')); // honeypot: bots fill hidden fields
  if (!f.ok) return res.page('pages/contact', { title: res.locals.t('contact.title'), form: f, topics: TOPICS, nav: 'contact' }, { status: 422 });
  await ratelimit.hit('contact_ip', ipHash(req.ip) || 'unknown');
  await content.createMessage({ ...f.values, user_id: req.user?.id || null, locale: req.lang });
  if (config.mail.staffInbox) {
    await mailer.send({
      to: config.mail.staffInbox, replyTo: f.values.email,
      subject: `[Contact] ${f.values.topic}: ${f.values.name}`,
      text: `${f.values.name} <${f.values.email}>${f.values.phone ? ` (${f.values.phone})` : ''}\nTopic: ${f.values.topic}\n\n${f.values.message}`,
      category: 'staff', template: 'contact',
    });
  }
  res.flash('success', 'contact.sent');
  res.redirect(303, res.locals.href('/contact'));
});

async function legal(req, res, slug) {
  const page = await content.page(slug, req.lang);
  if (!page) throw notFound();
  res.page('pages/legal', { title: page.title, page, blocks: content.blocks(page.body) });
}
router.get('/privacy', (req, res) => legal(req, res, 'privacy'));
router.get('/terms', (req, res) => legal(req, res, 'terms'));

module.exports = router;
