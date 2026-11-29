'use strict';
// Exercises: quizzes and code challenges attached to a course (and optionally a lesson).
//
// Answer keys stay on the server. What the browser receives is produced by publicQuestion(), which removes the key,
// hidden code tests and explanations. Results are revealed according to the exercise's reveal_answers policy:
//   after_each_attempt   correctness, correct answers and explanations after every attempt (practice)
//   after_final_attempt  only the score until the last allowed attempt is used, then everything
//   never                only the score
// Grading: objective questions are graded automatically. Short answers with no accepted answers, and code when no
// isolated execution service is configured, are marked "needs review" for an instructor.
const db = require('../db');
const coderunner = require('./coderunner');
const { AppError, badRequest, conflict, notFound } = require('../lib/errors');

const QUESTION_TYPES = ['single_choice', 'multiple_choice', 'true_false', 'short_answer', 'matching', 'ordering', 'code'];

async function get(id) {
  const x = await db.one(`select * from academy.exercises where id = $1`, [id]);
  if (!x) throw notFound();
  x.questions = await db.many(`select * from academy.exercise_questions where exercise_id = $1 order by position, created_at`, [id]);
  return x;
}

const listForCourse = (courseId, { publishedOnly = false } = {}) => db.many(
  `select x.*, l.title_en as lesson_title_en,
          (select count(*) from academy.exercise_questions q where q.exercise_id = x.id)::int as questions,
          (select count(*) from academy.exercise_attempts a where a.exercise_id = x.id)::int as attempts,
          (select count(*) from academy.exercise_attempts a where a.exercise_id = x.id and a.status = 'needs_review')::int as to_review
     from academy.exercises x left join academy.lessons l on l.id = x.lesson_id
    where x.course_id = $1 ${publishedOnly ? `and x.status = 'published'` : ''} order by x.created_at`, [courseId]);

async function save(id, courseId, v, userId) {
  if (v.lesson_id) {
    const l = await db.one(`select course_id from academy.lessons where id = $1`, [v.lesson_id]);
    if (!l || l.course_id !== courseId) throw badRequest('validation.invalid');
  }
  const args = [v.lesson_id, v.title_en, v.title_am, v.instructions_en, v.instructions_am, v.mode, v.difficulty, v.max_attempts, v.reveal_answers];
  if (id) {
    await db.query(`update academy.exercises set lesson_id = $2, title_en = $3, title_am = $4, instructions_en = $5, instructions_am = $6, mode = $7,
                    difficulty = $8, max_attempts = $9, reveal_answers = $10 where id = $1`, [id, ...args]);
    return id;
  }
  return (await db.one(`insert into academy.exercises (lesson_id, title_en, title_am, instructions_en, instructions_am, mode, difficulty, max_attempts,
                        reveal_answers, course_id, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`, [...args, courseId, userId])).id;
}

async function setStatus(id, status) {
  if (status === 'published') {
    const n = (await db.one(`select count(*)::int as n from academy.exercise_questions where exercise_id = $1`, [id])).n;
    if (!n) throw badRequest('exercises.no_questions');
  }
  await db.query(`update academy.exercises set status = $2, published_at = case when $2 = 'published' then coalesce(published_at, now()) else published_at end where id = $1`, [id, status]);
}

async function remove(id) {
  const n = (await db.one(`select count(*)::int as n from academy.exercise_attempts where exercise_id = $1`, [id])).n;
  if (n) throw conflict('exercises.has_attempts');
  await db.query(`delete from academy.exercises where id = $1`, [id]);
}

// ---------------------------------------------------------------- questions
async function saveQuestion(exerciseId, questionId, v) {
  const args = [v.type, v.prompt_en, v.prompt_am, JSON.stringify(v.options), JSON.stringify(v.answer), v.explanation_en, v.explanation_am, v.points];
  if (questionId) {
    const q = await db.one(`update academy.exercise_questions set type = $3, prompt_en = $4, prompt_am = $5, options = $6, answer = $7, explanation_en = $8,
                            explanation_am = $9, points = $10 where id = $1 and exercise_id = $2 returning id`, [questionId, exerciseId, ...args]);
    if (!q) throw notFound();
    return questionId;
  }
  const position = (await db.one(`select coalesce(max(position), 0) + 1 as p from academy.exercise_questions where exercise_id = $1`, [exerciseId])).p;
  return (await db.one(`insert into academy.exercise_questions (exercise_id, position, type, prompt_en, prompt_am, options, answer, explanation_en, explanation_am, points)
                        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`, [exerciseId, position, ...args])).id;
}
const deleteQuestion = (exerciseId, questionId) => db.query(`delete from academy.exercise_questions where id = $1 and exercise_id = $2`, [questionId, exerciseId]);

// Parses the authoring form of one question into { options, answer }. Returns an i18n error key on bad input.
function parseQuestionInput(type, b) {
  const lines = s => String(s || '').split('\n').map(x => x.trim()).filter(Boolean);
  if (type === 'single_choice' || type === 'multiple_choice') {
    const items = lines(b.choices);
    if (items.length < 2 || items.length > 12) return { error: 'exercises.choices_count' };
    const options = items.map((text, i) => ({ id: `o${i + 1}`, text: text.replace(/^\*\s*/, '') }));
    const correct = items.map((text, i) => (text.startsWith('*') ? `o${i + 1}` : null)).filter(Boolean);
    if (!correct.length || (type === 'single_choice' && correct.length !== 1)) return { error: type === 'single_choice' ? 'exercises.one_correct' : 'exercises.some_correct' };
    return { options, answer: { correct } };
  }
  if (type === 'true_false') {
    if (!['true', 'false'].includes(b.correct_tf)) return { error: 'validation.required' };
    return { options: [], answer: { correct: b.correct_tf === 'true' } };
  }
  if (type === 'short_answer') return { options: [], answer: { accepted: lines(b.accepted).slice(0, 30) } };
  if (type === 'matching') {
    const pairs = lines(b.pairs).map(l => l.split(/\s*=\s*/));
    if (pairs.length < 2 || pairs.length > 12 || pairs.some(p => p.length !== 2 || !p[0] || !p[1])) return { error: 'exercises.pairs_format' };
    const left = pairs.map((p, i) => ({ id: `l${i + 1}`, text: p[0] })), right = pairs.map((p, i) => ({ id: `r${i + 1}`, text: p[1] }));
    return { options: { left, right }, answer: { pairs: Object.fromEntries(left.map((l, i) => [l.id, right[i].id])) } };
  }
  if (type === 'ordering') {
    const items = lines(b.order_items);
    if (items.length < 2 || items.length > 12) return { error: 'exercises.order_count' };
    const options = items.map((text, i) => ({ id: `s${i + 1}`, text }));
    return { options, answer: { order: options.map(o => o.id) } };
  }
  if (type === 'code') {
    const arr = k => [].concat(b[k] ?? []);
    const names = arr('test_name'), stdins = arr('test_stdin'), expecteds = arr('test_expected'), modes = arr('test_mode'), hidden = new Set(arr('test_hidden'));
    const tests = [];
    for (let i = 0; i < Math.min(names.length, 20); i++) {
      if (!String(names[i] || '').trim() && !String(expecteds[i] || '').trim()) continue;
      tests.push({ id: `t${tests.length + 1}`, name: String(names[i] || `Test ${i + 1}`).trim().slice(0, 120), stdin: String(stdins[i] || '').replace(/\r\n?/g, '\n').slice(0, 5000),
        expected: String(expecteds[i] || '').replace(/\r\n?/g, '\n').slice(0, 5000), mode: modes[i] === 'contains' ? 'contains' : 'exact', hidden: hidden.has(String(i)) });
    }
    if (!tests.length) return { error: 'exercises.tests_required' };
    return {
      options: { language: 'python', starter_code: String(b.starter_code || '').replace(/\r\n?/g, '\n').slice(0, 20000), hints: lines(b.hints).slice(0, 10), tests },
      answer: {},
    };
  }
  return { error: 'validation.invalid' };
}

// What a student's browser may see of a question.
function publicQuestion(q, { shuffleSeed = 1 } = {}) {
  const out = { id: q.id, type: q.type, prompt_en: q.prompt_en, prompt_am: q.prompt_am, points: Number(q.points) };
  if (q.type === 'single_choice' || q.type === 'multiple_choice') out.options = q.options;
  if (q.type === 'matching') out.options = { left: q.options.left, right: shuffle(q.options.right, shuffleSeed) };
  if (q.type === 'ordering') out.options = shuffle(q.options, shuffleSeed + 7);
  if (q.type === 'code') out.options = { language: 'python', starter_code: q.options.starter_code, hints: q.options.hints, tests: q.options.tests.filter(t => !t.hidden) };
  return out;
}
function shuffle(list, seed) { // deterministic, so the order does not jump around between page loads
  const a = [...list];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) { s = (s * 9301 + 49297) % 233280; const j = Math.floor((s / 233280) * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  if (a.length > 1 && a.every((x, i) => x === list[i])) a.push(a.shift()); // never shown in the solved order
  return a;
}

// ---------------------------------------------------------------- grading
const norm = s => String(s ?? '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
const sameSet = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

async function gradeQuestion(q, raw) {
  const pts = Number(q.points);
  switch (q.type) {
    case 'single_choice': return { correct: raw === q.answer.correct[0], points: raw === q.answer.correct[0] ? pts : 0 };
    case 'multiple_choice': { const ok = Array.isArray(raw) && sameSet(raw, q.answer.correct); return { correct: ok, points: ok ? pts : 0 }; }
    case 'true_false': { const ok = (raw === 'true') === q.answer.correct && (raw === 'true' || raw === 'false'); return { correct: ok, points: ok ? pts : 0 }; }
    case 'short_answer': {
      if (!q.answer.accepted.length) return { review: true, points: null };
      const ok = q.answer.accepted.some(a => norm(a) === norm(raw));
      return { correct: ok, points: ok ? pts : 0 };
    }
    case 'matching': {
      const keys = Object.keys(q.answer.pairs);
      const right = keys.filter(k => raw && raw[k] === q.answer.pairs[k]).length;
      return { correct: right === keys.length, points: Math.round((pts * right / keys.length) * 100) / 100, partial: `${right}/${keys.length}` };
    }
    case 'ordering': { const ok = Array.isArray(raw) && raw.join('|') === q.answer.order.join('|'); return { correct: ok, points: ok ? pts : 0 }; }
    case 'code': {
      const code = String(raw?.code || '');
      if (!code.trim()) return { correct: false, points: 0 };
      const result = await coderunner.verify(code, q.options.tests);
      if (!result.verified) return { review: true, points: null, verification: result.error };
      const passed = result.results.filter(r => r.passed).length;
      return { correct: passed === result.results.length, points: Math.round((pts * passed / result.results.length) * 100) / 100, tests: result.results, verified: true };
    }
    default: return { review: true, points: null };
  }
}

// Normalises what the browser sent for each question into a stored answer (never trusting it beyond its shape).
function readAnswers(questions, body) {
  const answers = {};
  for (const q of questions) {
    const k = `q_${q.id}`;
    if (q.type === 'multiple_choice') answers[q.id] = [].concat(body[k] ?? []).map(String).slice(0, 12);
    else if (q.type === 'matching') answers[q.id] = Object.fromEntries(q.options.left.map(l => [l.id, String(body[`${k}_${l.id}`] || '')]));
    else if (q.type === 'ordering') {
      const ranks = q.options.map(o => ({ id: o.id, rank: Number(body[`${k}_${o.id}`]) || 99 }));
      answers[q.id] = ranks.sort((a, b) => a.rank - b.rank).map(r => r.id);
    } else if (q.type === 'code') {
      let client = [];
      try { client = JSON.parse(String(body[`${k}_client`] || '[]')).slice(0, 20).map(r => ({ name: String(r.name).slice(0, 120), passed: Boolean(r.passed) })); } catch { client = []; }
      answers[q.id] = { code: String(body[k] ?? '').replace(/\r\n?/g, '\n').slice(0, 50000), client_results: client };
    } else answers[q.id] = String(body[k] ?? '').slice(0, 2000);
  }
  return answers;
}

const attemptsFor = (exerciseId, enrollmentId) => db.many(
  `select * from academy.exercise_attempts where exercise_id = $1 and enrollment_id = $2 order by attempt_no desc`, [exerciseId, enrollmentId]);

async function submitAttempt(user, enrollment, exerciseId, body) {
  const x = await get(exerciseId);
  if (x.status !== 'published' || x.course_id !== enrollment.course_id) throw notFound();
  const answers = readAnswers(x.questions, body);
  const results = {};
  let score = 0, max = 0, review = false;
  for (const q of x.questions) {
    const r = await gradeQuestion(q, answers[q.id]);
    results[q.id] = r;
    max += Number(q.points);
    if (r.review) review = true; else score += r.points;
  }
  return db.tx(async q => {
    // Lock the student's attempts for this exercise so a double submit cannot exceed the attempt limit.
    await q.query(`select pg_advisory_xact_lock(hashtext($1))`, [`attempt:${exerciseId}:${enrollment.id}`]);
    const used = (await q.one(`select count(*)::int as n from academy.exercise_attempts where exercise_id = $1 and enrollment_id = $2`, [exerciseId, enrollment.id])).n;
    if (x.max_attempts && used >= x.max_attempts) throw new AppError(409, 'exercises.no_attempts_left');
    return q.one(
      `insert into academy.exercise_attempts (exercise_id, enrollment_id, course_id, user_id, attempt_no, answers, results, score, max_score, status)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
      [exerciseId, enrollment.id, enrollment.course_id, user.id, used + 1, JSON.stringify(answers), JSON.stringify(results), score, max, review ? 'needs_review' : 'graded']);
  });
}

// Whether the student may now see correct answers for this exercise.
function mayReveal(x, attemptsUsed) {
  if (x.reveal_answers === 'after_each_attempt') return attemptsUsed > 0;
  if (x.reveal_answers === 'after_final_attempt') return Boolean(x.max_attempts) && attemptsUsed >= x.max_attempts;
  return false;
}

// Instructor review of a "needs review" attempt: points per question that needed review, plus feedback.
async function reviewAttempt(actor, attemptId, pointsByQuestion, feedback) {
  return db.tx(async q => {
    const a = await q.one(`select * from academy.exercise_attempts where id = $1 for update`, [attemptId]);
    if (!a) throw notFound();
    const questions = await q.many(`select id, points from academy.exercise_questions where exercise_id = $1`, [a.exercise_id]);
    const results = a.results;
    let score = 0;
    for (const qq of questions) {
      const r = results[qq.id] || {};
      if (r.review || r.reviewed) {
        const p = pointsByQuestion[qq.id];
        if (p == null || Number.isNaN(Number(p)) || Number(p) < 0 || Number(p) > Number(qq.points)) throw badRequest('exercises.review_points', { max: Number(qq.points) });
        results[qq.id] = { ...r, review: false, reviewed: true, points: Number(p), correct: Number(p) === Number(qq.points) };
      }
      score += Number(results[qq.id]?.points || 0);
    }
    return q.one(`update academy.exercise_attempts set results = $2, score = $3, status = 'reviewed', feedback = $4, reviewed_by = $5, reviewed_at = now()
                  where id = $1 returning *`, [attemptId, JSON.stringify(results), score, feedback, actor.id]);
  });
}

const attemptForStaff = async id => {
  const a = await db.one(`select a.*, u.full_name, u.email, e.cohort_id, x.title_en as exercise_title from academy.exercise_attempts a
    join academy.users u on u.id = a.user_id join academy.enrollments e on e.id = a.enrollment_id join academy.exercises x on x.id = a.exercise_id where a.id = $1`, [id]);
  if (!a) throw notFound();
  return a;
};

const attemptsForStaff = (exerciseId, cohortIds) => db.many(
  `select a.id, a.attempt_no, a.score, a.max_score, a.status, a.submitted_at, u.full_name, co.name as cohort_name
     from academy.exercise_attempts a join academy.enrollments e on e.id = a.enrollment_id join academy.users u on u.id = a.user_id
     join academy.cohorts co on co.id = e.cohort_id
    where a.exercise_id = $1 and e.cohort_id = any($2::uuid[])
    order by case a.status when 'needs_review' then 0 else 1 end, a.submitted_at desc`, [exerciseId, cohortIds]);

module.exports = {
  QUESTION_TYPES, get, listForCourse, save, setStatus, remove, saveQuestion, deleteQuestion, parseQuestionInput, publicQuestion,
  gradeQuestion, readAnswers, attemptsFor, submitAttempt, mayReveal, reviewAttempt, attemptForStaff, attemptsForStaff,
};
