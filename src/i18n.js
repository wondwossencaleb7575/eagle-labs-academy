'use strict';
// Interface text lives in locales/<lang>.json; course content lives in the database (course_translations etc.).
// t('a.b', { name }) looks the key up in the active language, falls back to English, then to the key itself.
const fs = require('fs');
const path = require('path');

const LOCALES = ['en', 'am'];
const DEFAULT_LOCALE = 'en';
const DIR = path.join(__dirname, '..', 'locales');

const flatten = (obj, prefix = '', out = {}) => {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out); else out[key] = v;
  }
  return out;
};
const dict = Object.fromEntries(LOCALES.map(l => [l, flatten(JSON.parse(fs.readFileSync(path.join(DIR, `${l}.json`), 'utf8')))]));

function translate(locale, key, vars = {}) {
  let s = dict[locale]?.[key] ?? dict[DEFAULT_LOCALE][key];
  if (s === undefined) return key;
  if (Array.isArray(s)) return s;
  return String(s).replace(/\{(\w+)\}/g, (m, name) => (vars[name] !== undefined && vars[name] !== null ? String(vars[name]) : m));
}

const NUMBER = { en: new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }), am: new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }) };
const DATE = {
  en: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Addis_Ababa' }),
  am: new Intl.DateTimeFormat('am-ET', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Addis_Ababa' }),
};
const DATETIME = {
  en: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Addis_Ababa' }),
  am: new Intl.DateTimeFormat('am-ET', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Addis_Ababa' }),
};

// Builds the helpers templates use for one request.
function helpers(locale) {
  const t = (key, vars) => translate(locale, key, vars);
  const toDate = v => (v instanceof Date ? v : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T12:00:00Z`) : new Date(v));
  return {
    locale,
    locales: LOCALES,
    t,
    num: n => NUMBER[locale].format(Number(n)),
    money: (amount, currency = 'ETB') => (amount == null ? '' : t('common.money', { amount: NUMBER[locale].format(Number(amount)), currency: t(`currency.${String(currency).trim()}`) })),
    date: v => (v ? DATE[locale].format(toDate(v)) : ''),
    datetime: v => (v ? DATETIME[locale].format(toDate(v)) : ''),
    time: v => (v ? String(v).slice(0, 5) : ''),
    weekdays: days => (days || []).map(d => t(`weekday.${d}`)).join(locale === 'am' ? '፣ ' : ', '),
    // Picks the field for the active language from a row with *_en / *_am columns, falling back to English.
    pick: (row, field) => (row ? (locale === 'am' && row[`${field}_am`]) || row[`${field}_en`] || '' : ''),
  };
}

function preferredLocale(req) {
  const fromCookie = (req.cookies || {}).lang;
  if (LOCALES.includes(fromCookie)) return fromCookie;
  const accept = String(req.headers['accept-language'] || '').toLowerCase();
  return /(^|,)\s*am\b/.test(accept) ? 'am' : DEFAULT_LOCALE;
}

module.exports = { LOCALES, DEFAULT_LOCALE, translate, helpers, preferredLocale, dict };
