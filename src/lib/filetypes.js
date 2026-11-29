'use strict';
// Upload validation by CONTENT, not just by name: the file's first bytes must match its extension.
// Text formats must be valid UTF-8 without NUL bytes. Anything else is refused.
const TYPES = {
  pdf: { mime: 'application/pdf', magic: [[0x25, 0x50, 0x44, 0x46]], inline: true },
  png: { mime: 'image/png', magic: [[0x89, 0x50, 0x4e, 0x47]], inline: true },
  jpg: { mime: 'image/jpeg', magic: [[0xff, 0xd8, 0xff]], inline: true },
  jpeg: { mime: 'image/jpeg', magic: [[0xff, 0xd8, 0xff]], inline: true },
  gif: { mime: 'image/gif', magic: [[0x47, 0x49, 0x46, 0x38]], inline: true },
  webp: { mime: 'image/webp', magic: [[0x52, 0x49, 0x46, 0x46]], inline: true },
  zip: { mime: 'application/zip', magic: [[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06]] },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', magic: [[0x50, 0x4b, 0x03, 0x04]] },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', magic: [[0x50, 0x4b, 0x03, 0x04]] },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', magic: [[0x50, 0x4b, 0x03, 0x04]] },
  doc: { mime: 'application/msword', magic: [[0xd0, 0xcf, 0x11, 0xe0]] },
  xls: { mime: 'application/vnd.ms-excel', magic: [[0xd0, 0xcf, 0x11, 0xe0]] },
  ppt: { mime: 'application/vnd.ms-powerpoint', magic: [[0xd0, 0xcf, 0x11, 0xe0]] },
  mp4: { mime: 'video/mp4', check: b => b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp', inline: true },
  mp3: { mime: 'audio/mpeg', check: b => (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0), inline: true },
  // Text-like files are always served as text/plain or as downloads, never rendered as HTML.
  txt: { mime: 'text/plain; charset=utf-8', text: true },
  md: { mime: 'text/plain; charset=utf-8', text: true },
  py: { mime: 'text/plain; charset=utf-8', text: true },
  csv: { mime: 'text/plain; charset=utf-8', text: true },
  json: { mime: 'text/plain; charset=utf-8', text: true },
  ipynb: { mime: 'text/plain; charset=utf-8', text: true },
  html: { mime: 'text/plain; charset=utf-8', text: true },
  css: { mime: 'text/plain; charset=utf-8', text: true },
  js: { mime: 'text/plain; charset=utf-8', text: true },
  sql: { mime: 'text/plain; charset=utf-8', text: true },
};

const RESOURCE_TYPES = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'zip', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'mp4', 'mp3', 'txt', 'md', 'py', 'csv', 'json', 'ipynb', 'html', 'css', 'js', 'sql'];

const extOf = name => { const m = /\.([a-z0-9]{1,8})$/i.exec(String(name)); return m ? m[1].toLowerCase() : ''; };

function isUtf8Text(buf) {
  if (buf.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return true; } catch { return false; }
}

// Returns { ext, mime, inline } or null if the file is not an allowed, genuine file of its claimed type.
function identify(name, buf, allowed = RESOURCE_TYPES) {
  const ext = extOf(name);
  const type = TYPES[ext];
  if (!type || !allowed.includes(ext) || !buf || !buf.length) return null;
  if (type.text) return isUtf8Text(buf) ? { ext, mime: type.mime, inline: false } : null;
  const ok = type.check ? type.check(buf) : type.magic.some(sig => sig.every((byte, i) => buf[i] === byte));
  return ok ? { ext, mime: type.mime, inline: Boolean(type.inline) } : null;
}

// A safe display/storage file name: no paths, no control characters, limited length.
function safeName(name) {
  const base = String(name || 'file').split(/[\\/]/).pop().normalize('NFC').replace(/[\u0000-\u001f\u007f"<>:|?*]/g, '').replace(/\s+/g, ' ').trim();
  const ext = extOf(base);
  const stem = base.slice(0, ext ? -(ext.length + 1) : undefined).slice(0, 120) || 'file';
  return ext ? `${stem}.${ext}` : stem;
}

module.exports = { identify, safeName, extOf, RESOURCE_TYPES, TYPES };
