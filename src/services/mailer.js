'use strict';
// Sends transactional email over SMTP (Gmail with an app password by default).
// Without SMTP settings, development prints messages to the console and tests collect them in `outbox`.
const nodemailer = require('nodemailer');
const config = require('../config');

const outbox = [];
let transport = null;

function getTransport() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: config.mail.host,
      port: config.mail.port,
      secure: config.mail.port === 465,
      auth: { user: config.mail.user, pass: config.mail.pass },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }
  return transport;
}

// Returns true when the message was handed to the mail server (or captured in test/dev).
async function send({ to, bcc, subject, text, replyTo }) {
  const msg = { from: config.mail.from, to, bcc, subject, text, replyTo };
  if (config.isTest) { outbox.push(msg); return true; }
  if (!config.mail.configured) {
    if (!config.isProd) console.log(`\n[mail not configured: development copy]\nTo: ${to}\nSubject: ${subject}\n\n${text}\n`);
    return false;
  }
  try {
    await getTransport().sendMail(msg);
    return true;
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'email send failed', code: err.code || null }));
    return false;
  }
}

module.exports = { send, outbox };
