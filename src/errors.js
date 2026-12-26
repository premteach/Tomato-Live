'use strict';

// One consistent error format everywhere:
//   { "error": { "code": "MACHINE_CODE", "message": "human readable" } }
class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const badRequest = (message, code = 'VALIDATION_ERROR') => new ApiError(400, code, message);
const unauthorized = (message = 'Authentication required') => new ApiError(401, 'UNAUTHORIZED', message);
const forbidden = (message = 'Forbidden') => new ApiError(403, 'FORBIDDEN', message);
const notFound = (message = 'Not found') => new ApiError(404, 'NOT_FOUND', message);
const conflict = (message, code = 'CONFLICT') => new ApiError(409, code, message);

// Wrap async route handlers so thrown ApiErrors reach the error handler.
function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Request body is not valid JSON' } });
  }
  console.error(err);
  return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
}

module.exports = { ApiError, badRequest, unauthorized, forbidden, notFound, conflict, wrap, errorHandler };
