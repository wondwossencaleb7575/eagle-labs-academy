'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, admin;
before(async () => { await h.resetDatabase(); app = await h.startApp(); admin = await h.staff(app.base, ['admin']); });
after(async () => { await app.close(); await h.db.close(); });

const baseCourse = {
  slug: 'data-basics', category_id: '', level: 'beginner', delivery_mode: 'online', duration_weeks: '6', session_count: '18',
  schedule_days: ['2', '4'], languages: ['en', 'am'], cover_image_url: '/img/courses/python.svg', position: '9',
  en_title: 'Data Basics', en_summary: 'Spreadsheets and data for beginners.', en_description: 'First paragraph.\n\nSecond paragraph.',
  en_objectives: 'Clean data\nMake charts', en_prerequisites: 'A laptop',
  am_title: 'የዳታ መሰረታዊያን', am_summary: 'ለጀማሪዎች ስፕሬድሺትና ዳታ።',
  monthly_amount: '900', full_amount: '1600', full_months: '2',
  modules_en: 'Week 1: Sheets | Getting around\nWeek 2: Charts | Visualising data', modules_am: 'ሳምንት 1 | መግቢያ',
};

test('the three initial programs are published from the database', async () => {
  const res = await new h.Browser(app.base).get('/en/courses');
  assert.equal(res.status, 200);
  for (const title of ['Python Programming', 'AI Mastery', 'VIP Web Development']) assert.match(res.text, new RegExp(title));
  const ai = await new h.Browser(app.base).get('/en/courses/ai-mastery');
  assert.match(ai.text, /1,500 ETB/);
  assert.match(ai.text, /1,000 ETB/);
  assert.match(ai.text, /8 weeks/);
  assert.match(ai.text, /In person/);
  const am = await new h.Browser(app.base).get('/am/courses/python-programming');
  assert.match(am.text, /የፓይተን ፕሮግራሚንግ/);
  assert.match(am.text, /ብር/);
});

test('admin creates a course as a draft, which stays hidden until published', async () => {
  await admin.browser.get('/en/admin/courses/new');
  const res = await admin.browser.post('/en/admin/courses', baseCourse);
  assert.equal(res.status, 303, res.text.slice(0, 500));
  const id = res.location.split('/').pop();
  const row = await h.db.one(`select status, schedule_days, languages from academy.courses where id = $1`, [id]);
  assert.equal(row.status, 'draft');
  assert.deepEqual(row.schedule_days, [2, 4]);
  assert.deepEqual(row.languages, ['en', 'am']);
  const plans = await h.db.many(`select kind, amount, months from academy.course_price_plans where course_id = $1 order by kind`, [id]);
  assert.deepEqual(plans.map(p => [p.kind, p.amount, p.months]), [['full_course', '1600.00', 2], ['monthly', '900.00', null]]);
  const mods = await h.db.many(`select title_en, summary_en, title_am from academy.course_modules where course_id = $1 order by position`, [id]);
  assert.deepEqual(mods.map(m => [m.title_en, m.summary_en, m.title_am]), [['Week 1: Sheets', 'Getting around', 'ሳምንት 1'], ['Week 2: Charts', 'Visualising data', null]]);

  const visitor = new h.Browser(app.base);
  assert.equal((await visitor.get('/en/courses/data-basics')).status, 404);
  assert.doesNotMatch((await visitor.get('/en/courses')).text, /Data Basics/);

  assert.equal((await admin.browser.post(`/en/admin/courses/${id}/status`, { status: 'published' })).status, 303);
  const page = await visitor.get('/en/courses/data-basics');
  assert.equal(page.status, 200);
  assert.match(page.text, /Data Basics/);
  assert.match(page.text, /900 ETB/);
  assert.match((await visitor.get('/am/courses/data-basics')).text, /የዳታ መሰረታዊያን/);

  // edit
  const edited = await admin.browser.post(`/en/admin/courses/${id}`, { ...baseCourse, en_title: 'Data Basics 2', full_amount: '' });
  assert.equal(edited.status, 303);
  const page2 = await visitor.get('/en/courses/data-basics');
  assert.match(page2.text, /Data Basics 2/);
  assert.doesNotMatch(page2.text, /1,600 ETB/, 'emptied plan is no longer offered');

  // unpublish then archive
  await admin.browser.post(`/en/admin/courses/${id}/status`, { status: 'draft' });
  assert.equal((await visitor.get('/en/courses/data-basics')).status, 404);
  await admin.browser.post(`/en/admin/courses/${id}/status`, { status: 'archived' });
  assert.equal((await h.db.one(`select status from academy.courses where id = $1`, [id])).status, 'archived');
  const audit = await h.db.many(`select action from academy.audit_log where entity_id = $1 order by id`, [id]);
  assert.deepEqual(audit.map(a => a.action), ['course.create', 'course.status', 'course.update', 'course.status', 'course.status']);
});

test('course form validation and duplicate URL names', async () => {
  const bad = await admin.browser.post('/en/admin/courses', { ...baseCourse, slug: 'Bad Slug!', en_title: '', languages: [], cover_image_url: 'javascript:alert(1)', monthly_amount: 'abc' });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /lowercase letters, numbers and hyphens/);
  assert.match(bad.text, /https:\/\/ link or a path/);
  assert.match(bad.text, /Enter an amount/);
  const dup = await admin.browser.post('/en/admin/courses', { ...baseCourse, slug: 'python-programming' });
  assert.equal(dup.status, 409);
  assert.match(dup.text, /already uses this URL name/);
});

test('content is escaped, never rendered as HTML', async () => {
  const res = await admin.browser.post('/en/admin/courses', { ...baseCourse, slug: 'xss-check', en_title: '<script>alert(1)</script>', en_summary: '<img src=x onerror=alert(1)>' });
  const id = res.location.split('/').pop();
  await admin.browser.post(`/en/admin/courses/${id}/status`, { status: 'published' });
  const page = await new h.Browser(app.base).get('/en/courses/xss-check');
  assert.doesNotMatch(page.text, /<script>alert\(1\)<\/script>/);
  assert.match(page.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(page.text, /<img src=x onerror/);
  await admin.browser.post(`/en/admin/courses/${id}/status`, { status: 'archived' });
});

test('catalog search and filters', async () => {
  const b = new h.Browser(app.base);
  const online = await b.get('/en/courses?delivery=online');
  assert.match(online.text, /Python Programming/);
  assert.doesNotMatch(online.text, /AI Mastery/);
  const search = await b.get('/en/courses?q=mastery');
  assert.match(search.text, /AI Mastery/);
  assert.doesNotMatch(search.text, /VIP Web Development/);
  const cat = await b.get('/en/courses?category=web-development');
  assert.match(cat.text, /VIP Web Development/);
  assert.doesNotMatch(cat.text, /Python Programming/);
  const none = await b.get('/en/courses?q=zzzz-nothing');
  assert.match(none.text, /No courses match your filters/);
  const weird = await b.get('/en/courses?q=%25_%5C&delivery=bogus&category=%3Cx%3E');
  assert.equal(weird.status, 200, 'odd input is handled safely');
});

test('categories can be created, renamed and deleted without deleting courses', async () => {
  await admin.browser.get('/en/admin/categories');
  assert.equal((await admin.browser.post('/en/admin/categories', { slug: 'design', name_en: 'Design', name_am: 'ዲዛይን', position: '4' })).status, 303);
  const cat = await h.db.one(`select id from academy.course_categories where slug = 'design'`);
  await admin.browser.post(`/en/admin/categories/${cat.id}`, { slug: 'ui-design', name_en: 'UI Design', name_am: '', position: '4' });
  assert.equal((await h.db.one(`select name_en from academy.course_categories where id = $1`, [cat.id])).name_en, 'UI Design');
  const web = await h.db.one(`select id from academy.course_categories where slug = 'web-development'`);
  await admin.browser.post(`/en/admin/categories/${web.id}/delete`, {});
  const course = await h.db.one(`select category_id, status from academy.courses where slug = 'vip-web-development'`);
  assert.equal(course.category_id, null);
  assert.equal(course.status, 'published');
});

test('cohorts: create with schedule and instructors, validate capacity and times', async () => {
  const instructor = await h.staff(app.base, ['instructor'], { name: 'Selam Tesfaye' });
  const course = await h.db.one(`select id from academy.courses where slug = 'ai-mastery'`);
  await admin.browser.get('/en/admin/cohorts/new');
  const bad = await admin.browser.post('/en/admin/cohorts', {
    course_id: course.id, name: 'Bad', capacity: '0', enrollment_status: 'open', status: 'planned',
    starts_on: '2027-02-10', ends_on: '2027-01-01', slot_day: ['1'], slot_start: ['18:00'], slot_end: ['17:00'],
  });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /end date must be after the start date/);
  assert.match(bad.text, /later end time/);

  const res = await admin.browser.post('/en/admin/cohorts', {
    course_id: course.id, name: 'February 2027 intake', capacity: '25', enrollment_status: 'open', status: 'planned',
    starts_on: '2027-02-01', ends_on: '2027-03-26', location: 'Haramaya University', languages: ['am'],
    slot_day: ['1', '3', '5'], slot_start: ['17:30', '17:30', '17:30'], slot_end: ['19:30', '19:30', '19:30'],
    instructor_ids: [instructor.id], [`role_${instructor.id}`]: 'lead',
  });
  assert.equal(res.status, 303, res.text.slice(0, 400));
  const id = res.location.split('/').pop();
  const slots = await h.db.many(`select weekday, start_time from academy.cohort_schedule_slots where cohort_id = $1 order by weekday`, [id]);
  assert.deepEqual(slots.map(s => [s.weekday, s.start_time]), [[1, '17:30:00'], [3, '17:30:00'], [5, '17:30:00']]);

  const page = await new h.Browser(app.base).get('/en/courses/ai-mastery');
  assert.match(page.text, /February 2027 intake/);
  assert.match(page.text, /Mon 17:30–19:30/);
  assert.match(page.text, /25 of 25 seats left/);
  assert.match(page.text, /Haramaya University/);

  const teach = await instructor.browser.get('/en/teach');
  assert.match(teach.text, /February 2027 intake/);
  assert.match(teach.text, /Mon 17:30–19:30/);

  // a non-instructor cannot be assigned
  const student = await h.registerStudent(app.base);
  await admin.browser.post(`/en/admin/cohorts/${id}`, {
    course_id: course.id, name: 'February 2027 intake', capacity: '25', enrollment_status: 'open', status: 'planned',
    instructor_ids: [student.id],
  });
  const assigned = await h.db.many(`select user_id from academy.cohort_instructors where cohort_id = $1`, [id]);
  assert.ok(!assigned.some(a => a.user_id === student.id));
});

test('course instructors appear publicly only when their profile is published', async () => {
  const instructor = await h.staff(app.base, ['instructor'], { name: 'Hana Girma' });
  const course = await h.db.one(`select id from academy.courses where slug = 'python-programming'`);
  await admin.browser.post(`/en/admin/courses/${course.id}/instructors`, { instructor_ids: [instructor.id], [`role_${instructor.id}`]: 'lead' });
  await instructor.browser.get('/en/teach/profile');
  await instructor.browser.post('/en/teach/profile', { headline_en: 'Python developer', bio_en: 'Teaches Python.' });
  const before = await new h.Browser(app.base).get('/en/courses/python-programming');
  assert.doesNotMatch(before.text, /Hana Girma/);
  // instructors cannot publish themselves
  await instructor.browser.post('/en/teach/profile', { headline_en: 'Python developer', is_public: 'on' });
  assert.equal((await h.db.one(`select is_public from academy.instructor_profiles where user_id = $1`, [instructor.id])).is_public, false);
  await admin.browser.post(`/en/admin/users/${instructor.id}/instructor-profile`, { headline_en: 'Python developer', bio_en: 'Teaches Python.', is_public: 'on' });
  const after = await new h.Browser(app.base).get('/en/courses/python-programming');
  assert.match(after.text, /Hana Girma/);
  assert.match((await new h.Browser(app.base).get('/en')).text, /Hana Girma/);
});

test('legal pages and FAQs are editable', async () => {
  await admin.browser.get('/en/admin/pages/terms');
  await admin.browser.post('/en/admin/pages/terms/am', { title: 'ውሎች', body: '## ክፍል\nጽሑፍ <b>bold</b>' });
  const am = await new h.Browser(app.base).get('/am/terms');
  assert.match(am.text, /ውሎች/);
  assert.match(am.text, /&lt;b&gt;bold&lt;\/b&gt;/);
  const enPriv = await new h.Browser(app.base).get('/am/privacy');
  assert.match(enPriv.text, /በእንግሊዝኛ ብቻ ይገኛል/, 'Amharic notice that the page is English-only');
  assert.match(enPriv.text, /<article class="prose" lang="en">/);

  await admin.browser.get('/en/admin/faqs/new');
  assert.equal((await admin.browser.post('/en/admin/faqs', { question_en: 'Is there homework?', answer_en: 'Yes, short assignments.', is_published: 'on', position: '20' })).status, 303);
  assert.match((await new h.Browser(app.base).get('/en/faq')).text, /Is there homework\?/);
});

test('contact form stores the message, notifies staff and blocks bots', async () => {
  const b = new h.Browser(app.base);
  await b.get('/en/contact');
  const bad = await b.post('/en/contact', { name: '', email: 'x', message: 'hi' });
  assert.equal(bad.status, 422);
  const ok = await b.post('/en/contact', { name: 'Meron', email: 'meron@example.com', topic: 'courses', message: 'When does the next Python intake start?' });
  assert.equal(ok.status, 303);
  assert.ok(await h.db.one(`select 1 as ok from academy.contact_messages where email = 'meron@example.com'`));
  assert.match(h.lastMailTo('staff@academy.test').subject, /Contact/);
  await b.post('/en/contact', { name: 'Bot', email: 'bot@example.com', message: 'Buy cheap things now!!!', website: 'http://spam' });
  assert.equal(await h.db.one(`select 1 as ok from academy.contact_messages where email = 'bot@example.com'`), null);
});
