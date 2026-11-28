'use strict';
// An error whose message is safe to show to the user. `key` is an i18n key; `status` the HTTP status.
class AppError extends Error {
  constructor(status, key, vars = {}) {
    super(key);
    this.status = status;
    this.key = key;
    this.vars = vars;
  }
}
const badRequest = (key, vars) => new AppError(400, key, vars);
const forbidden = (key = 'errors.forbidden') => new AppError(403, key);
const notFound = (key = 'errors.not_found') => new AppError(404, key);
const conflict = (key, vars) => new AppError(409, key, vars);
const tooMany = (key = 'errors.too_many') => new AppError(429, key);

module.exports = { AppError, badRequest, forbidden, notFound, conflict, tooMany };
