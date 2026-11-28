'use strict';
// One-shot messages that survive a redirect ("Course saved."), kept in a signed cookie.
const cookies = require('../lib/cookies');
const { hmac, safeEqual } = require('../lib/crypto');

function flash(req, res, next) {
  const raw = cookies.get(req, 'flash');
  res.locals.flash = [];
  if (raw) {
    const [body, sig] = raw.split('.');
    if (body && sig && safeEqual(hmac(`flash:${body}`), sig)) {
      try { res.locals.flash = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')).slice(0, 5); } catch { /* ignore */ }
    }
    cookies.clear(res, 'flash');
  }
  // type: success | error | info; key: i18n key
  res.flash = (type, key, vars = {}) => {
    const list = [{ type, key, vars }];
    const body = Buffer.from(JSON.stringify(list)).toString('base64url');
    cookies.set(res, 'flash', `${body}.${hmac(`flash:${body}`)}`, { maxAge: 120 });
  };
  next();
}

module.exports = flash;
