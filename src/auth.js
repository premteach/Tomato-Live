'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config');
const store = require('./store');
const { unauthorized, forbidden } = require('./errors');

const ROLES = ['customer', 'restaurant', 'rider', 'admin'];

function signToken(actor) {
  return jwt.sign({ sub: actor.id, role: actor.role }, config.jwtSecret, { expiresIn: '7d' });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// Bearer token normally; ?token= also accepted because browser EventSource
// (SSE) cannot set headers.
function authRequired(req, res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;
  if (!token) return next(unauthorized('Missing bearer token'));
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return next(unauthorized('Invalid or expired token'));
  }
  const actor = store.actors.get(payload.sub);
  if (!actor) return next(unauthorized('Token subject no longer exists'));
  req.actor = actor;
  return next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.actor) return next(unauthorized());
    if (!roles.includes(req.actor.role)) {
      return next(forbidden(`Role ${req.actor.role} cannot perform this action`));
    }
    return next();
  };
}

module.exports = { ROLES, signToken, hashPassword, verifyPassword, authRequired, requireRole };
