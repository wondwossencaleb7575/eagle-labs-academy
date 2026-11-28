'use strict';
const crypto = require('crypto');
const { promisify } = require('util');
const config = require('../config');

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(String(pw).normalize('NFKC'), salt, 64, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}
async function verifyPassword(pw, stored) {
  const [alg, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(String(pw).normalize('NFKC'), Buffer.from(salt, 'base64'), want.length, SCRYPT);
  return crypto.timingSafeEqual(want, got);
}
// Used when an email has no account, so a failed sign-in takes the same time either way.
let dummy;
const dummyHash = () => (dummy ||= hashPassword('timing-equaliser-not-a-real-password'));

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = v => crypto.createHash('sha256').update(String(v)).digest('hex');
const hmac = v => crypto.createHmac('sha256', config.appSecret).update(String(v)).digest('base64url');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
// Network addresses are stored only as keyed hashes (enough to rate-limit and spot abuse, not to identify anyone).
const ipHash = ip => (ip ? hmac(`ip:${ip}`).slice(0, 32) : null);

module.exports = { hashPassword, verifyPassword, dummyHash, randomToken, sha256, hmac, safeEqual, ipHash };
