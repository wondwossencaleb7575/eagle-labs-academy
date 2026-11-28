'use strict';
const config = require('../config');

function parse(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (!(k in out)) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = ''; } }
  }
  return out;
}

// In production cookies use the __Host- prefix: the browser then insists on Secure, Path=/ and no Domain,
// so a sibling subdomain cannot plant or overwrite them.
const name = base => (config.isProd ? `__Host-${base}` : base);

function serialize(base, value, { maxAge, httpOnly = true, sameSite = 'Lax' } = {}) {
  const parts = [`${name(base)}=${encodeURIComponent(value)}`, 'Path=/', `SameSite=${sameSite}`];
  if (httpOnly) parts.push('HttpOnly');
  if (config.isProd) parts.push('Secure');
  if (maxAge !== undefined) parts.push(`Max-Age=${Math.floor(maxAge)}`);
  return parts.join('; ');
}

function set(res, base, value, opts) { res.append('Set-Cookie', serialize(base, value, opts)); }
function clear(res, base) { res.append('Set-Cookie', serialize(base, '', { maxAge: 0 })); }
const get = (req, base) => (req.cookies || {})[name(base)];

module.exports = { parse, set, clear, get, name };
