'use strict';
// Sends email over SMTP (Gmail with an app password by default) and records every message in academy.email_log.
//
//   * Every message gets a branded, responsive HTML version built from its text (plus the plain text part).
//   * The log records status per recipient: sent | failed | skipped (mail not configured, or a duplicate dedupe key).
//     Nothing is reported as sent unless the SMTP server accepted it.
//   * Failed messages are retried by the daily job (up to 3 attempts in 2 days). Their bodies are kept only until they
//     are sent, and never for "security" messages (verification and password links): those are not retried, the user
//     simply asks for a new link.
//   * dedupeKey: the same key is never sent twice (e.g. one reminder per student per deadline).
// Without SMTP settings, development prints messages to the console and tests collect them in `outbox`.
const nodemailer = require('nodemailer');
const config = require('../config');
const db = require('../db');

const outbox = [];
let transport = null;

function getTransport() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: config.mail.host, port: config.mail.port, secure: config.mail.port === 465,
      auth: { user: config.mail.user, pass: config.mail.pass },
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    });
  }
  return transport;
}

// ---------------------------------------------------------------- branded HTML layout
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

// Text -> HTML paragraphs. A line that is only a link to this site becomes a button; other links stay inline.
function bodyHtml(text, buttonLabel) {
  const button = url => `<p style="margin:24px 0 8px"><a href="${esc(url)}" style="display:inline-block;background:#3d5cff;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600">${esc(buttonLabel)}</a></p>
<p style="margin:0 0 16px;font-size:12px;color:#6b7385;word-break:break-all">${esc(url)}</p>`;
  const isAppLink = l => /^https?:\/\/\S+$/.test(l) && l.startsWith(config.appUrl);
  const paras = String(text || '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  return paras.map(p => {
    // A line that is only a link to this site becomes a button; the rest of the paragraph stays text.
    const parts = [];
    let buf = [];
    const flush = () => { if (buf.length) parts.push(`<p style="margin:0 0 16px">${buf.map(l => esc(l).replace(URL_RE, u => `<a href="${u}" style="color:#3d5cff">${u}</a>`)).join('<br>')}</p>`); buf = []; };
    for (const line of p.split('\n')) {
      if (isAppLink(line.trim())) { flush(); parts.push(button(line.trim())); } else buf.push(line);
    }
    flush();
    return parts.join('\n');
  }).join('\n');
}

function layout({ subject, text, academy, footer, buttonLabel, lang = 'en' }) {
  return `<!doctype html>
<html lang="${esc(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f2f3f7;font-family:-apple-system,'Segoe UI',Roboto,'Noto Sans Ethiopic',Helvetica,Arial,sans-serif;color:#1d2230">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3f7"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:#0b0d12;padding:22px 28px;border-bottom:3px solid #3d5cff">
  <span style="font-size:18px;font-weight:600;color:#ffffff">${esc(academy)}</span><br><span style="font-size:12px;color:#9aa5bd">Build. Solve. Launch.</span>
</td></tr>
<tr><td style="padding:28px;font-size:15px;line-height:1.6">
  <h1 style="margin:0 0 18px;font-size:20px;line-height:1.3;color:#0b0d12">${esc(subject)}</h1>
  ${bodyHtml(text, buttonLabel)}
</td></tr>
<tr><td style="padding:18px 28px;background:#f7f8fb;font-size:12px;line-height:1.5;color:#6b7385">${esc(footer || academy)}</td></tr>
</table></td></tr></table></body></html>`;
}

// ---------------------------------------------------------------- sending
async function brand(lang) {
  try {
    const s = await require('./settings').all();
    const name = s['email.from_name'] || s['academy.name'];
    return { academy: s['academy.name'], fromName: name, footer: [s['email.footer'], s['contact.email']].filter(Boolean).join(' · ') || s['academy.name'],
      buttonLabel: lang === 'am' ? 'ይክፈቱ' : 'Open' };
  } catch { return { academy: 'Eagle Labs Academy', fromName: 'Eagle Labs Academy', footer: 'Eagle Labs Academy', buttonLabel: 'Open' }; }
}
function fromHeader(name) {
  const m = String(config.mail.from).match(/<([^>]+)>/);
  const addr = m ? m[1] : config.mail.from;
  return name ? `"${String(name).replace(/["\\\r\n]/g, '')}" <${addr}>` : config.mail.from;
}

async function deliver(msg) {
  if (config.isTest) { outbox.push(msg); return { ok: true, id: `test-${outbox.length}` }; }
  if (!config.mail.configured) {
    if (!config.isProd) console.log(`\n[mail not configured: development copy]\nTo: ${msg.to}${msg.bcc ? ` (bcc ${[].concat(msg.bcc).length})` : ''}\nSubject: ${msg.subject}\n\n${msg.text}\n`);
    return { ok: false, skipped: true, error: 'mail not configured' };
  }
  try {
    const info = await getTransport().sendMail(msg);
    return { ok: true, id: info.messageId || null };
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'email send failed', code: err.code || null }));
    return { ok: false, error: String(err.code || err.responseCode || err.message || 'error').slice(0, 300) };
  }
}

// Returns true when the mail server accepted the message (or a duplicate was already sent).
// recipients: `to` (one address) and optionally `bcc` (many, e.g. a cohort announcement; one log row per address).
async function send({ to, bcc, subject, text, replyTo, category = 'account', template = null, userId = null, userIds = null, dedupeKey = null, lang = 'en' }) {
  const b = await brand(lang);
  const html = layout({ subject, text, academy: b.academy, footer: b.footer, buttonLabel: b.buttonLabel, lang });
  const keepBody = category !== 'security';
  const recipients = bcc ? [].concat(bcc) : [to];
  const ids = [];
  try {
    for (let i = 0; i < recipients.length; i++) {
      const row = await db.one(
        `insert into academy.email_log (category, template, to_email, user_id, subject, body_text, body_html, dedupe_key)
         values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (dedupe_key) do nothing returning id`,
        [category, template, recipients[i], (userIds && userIds[i]) || (recipients.length === 1 ? userId : null), String(subject).slice(0, 300),
          keepBody ? text : null, keepBody ? html : null, dedupeKey ? (recipients.length > 1 ? `${dedupeKey}:${recipients[i]}` : dedupeKey) : null]);
      if (row) ids.push(row.id);
    }
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'email log failed', err: err.message })); // never block the action itself
  }
  if (dedupeKey && !ids.length) return true; // already sent before
  const result = await deliver({ from: fromHeader(b.fromName), to: bcc ? config.mail.from : to, bcc, subject, text, html, replyTo });
  if (ids.length) {
    await db.query(
      `update academy.email_log set status = $2, error = $3, provider_id = $4, attempts = attempts + 1, last_attempt_at = now(),
              sent_at = case when $2 = 'sent' then now() end,
              body_text = case when $2 = 'sent' then null else body_text end, body_html = case when $2 = 'sent' then null else body_html end
        where id = any($1::bigint[])`,
      [ids, result.ok ? 'sent' : result.skipped ? 'skipped' : 'failed', result.ok ? null : result.error, result.id || null]).catch(() => {});
  }
  return result.ok;
}

// Daily job: retry failed messages that still have a body (never security ones), up to 3 attempts within 2 days.
async function retryFailed({ limit = 50, id = null } = {}) {
  if (!config.mail.configured && !config.isTest) return 0;
  const rows = await db.many(
    `select * from academy.email_log where status = 'failed' and body_text is not null and attempts < 3 and created_at > now() - interval '2 days'
       ${id ? 'and id = $2' : ''} order by id limit $1`, id ? [limit, id] : [limit]);
  let sent = 0;
  for (const r of rows) {
    const b = await brand('en');
    const res = await deliver({ from: fromHeader(b.fromName), to: r.to_email, subject: r.subject, text: r.body_text, html: r.body_html });
    await db.query(
      `update academy.email_log set status = $2, error = $3, provider_id = coalesce($4, provider_id), attempts = attempts + 1, last_attempt_at = now(),
              sent_at = case when $2 = 'sent' then now() end, body_text = case when $2 = 'sent' then null else body_text end,
              body_html = case when $2 = 'sent' then null else body_html end where id = $1`,
      [r.id, res.ok ? 'sent' : 'failed', res.ok ? null : res.error, res.id || null]);
    if (res.ok) sent++;
  }
  // Bodies of messages that will never be retried are removed.
  await db.query(`update academy.email_log set body_text = null, body_html = null where body_text is not null and (status <> 'failed' or attempts >= 3 or created_at < now() - interval '2 days')`);
  return sent;
}

const log = ({ status = '', category = '', page = 1, perPage = 50 } = {}) => {
  const params = [], where = [];
  if (['queued', 'sent', 'failed', 'skipped'].includes(status)) { params.push(status); where.push(`status = $${params.length}`); }
  if (category) { params.push(category); where.push(`category = $${params.length}`); }
  params.push(perPage + 1, (page - 1) * perPage);
  return db.many(`select id, category, template, to_email, subject, status, error, attempts, created_at, sent_at, last_attempt_at
    from academy.email_log ${where.length ? `where ${where.join(' and ')}` : ''} order by id desc limit $${params.length - 1} offset $${params.length}`, params);
};
const logCounts = () => db.one(`select count(*) filter (where status = 'sent' and created_at > now() - interval '7 days')::int as sent_7d,
  count(*) filter (where status = 'failed')::int as failed, count(*) filter (where status = 'skipped' and created_at > now() - interval '7 days')::int as skipped_7d
  from academy.email_log`);

module.exports = { send, outbox, retryFailed, log, logCounts, layout, bodyHtml };
