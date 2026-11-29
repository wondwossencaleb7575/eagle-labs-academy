'use strict';
// Parses multipart/form-data (forms with files) into req.body and req.files, with hard limits.
// Files are held in memory (they are small: MAX_UPLOAD_MB each) and validated by content before storage.
// Parsing happens once, globally, before the CSRF check (the token travels as a form field); routes that accept
// files then declare their own limit with multipart({ maxFiles }). Any other route ignores req.files.
const Busboy = require('busboy');
const { AppError } = require('./errors');
const { MAX_UPLOAD_MB } = require('../services/storage');

const MAX_FILES = 10;
const isMultipart = req => /^multipart\/form-data/i.test(req.headers['content-type'] || '');

function parse(req) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { files: MAX_FILES, fileSize: MAX_UPLOAD_MB * 1024 * 1024, fields: 300, fieldSize: 200 * 1024, parts: 400 } });
    } catch { return reject(new AppError(400, 'errors.bad_request')); }
    const body = {}, files = [];
    let failed = null;
    bb.on('field', (name, value) => {
      if (name in body) body[name] = [].concat(body[name], value); else body[name] = value;
    });
    bb.on('file', (name, stream, info) => {
      const chunks = [];
      let size = 0;
      stream.on('data', c => { size += c.length; chunks.push(c); });
      stream.on('limit', () => { failed = failed || new AppError(413, 'uploads.too_big', { mb: MAX_UPLOAD_MB }); });
      stream.on('end', () => { if (info.filename && size > 0) files.push({ field: name, filename: info.filename, size, buffer: Buffer.concat(chunks) }); });
    });
    bb.on('filesLimit', () => { failed = failed || new AppError(413, 'uploads.too_many'); });
    bb.on('error', () => { failed = failed || new AppError(400, 'errors.bad_request'); });
    bb.on('close', () => {
      req.body = body;
      req.files = files;
      req.multipartParsed = true;
      if (failed) reject(failed); else resolve();
    });
    req.pipe(bb);
  });
}

// Global middleware: parse multipart bodies (only for state-changing methods).
function parseMultipart(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !isMultipart(req)) return next();
  parse(req).then(() => next(), next);
}

// Route-level declaration: this route accepts up to maxFiles files.
function multipart({ maxFiles = MAX_FILES } = {}) {
  return (req, res, next) => {
    if (!req.multipartParsed) req.files = [];
    if (req.files.length > maxFiles) return next(new AppError(413, 'uploads.too_many'));
    next();
  };
}

module.exports = { multipart, parseMultipart };
