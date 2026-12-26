'use strict';

const express = require('express');
const config = require('../config');
const store = require('../store');
const { createActor } = require('../actors');
const { ROLES, signToken, hashPassword, verifyPassword } = require('../auth');
const { badRequest, conflict, unauthorized, wrap } = require('../errors');
const { requireObject, requireString } = require('../validate');

const router = express.Router();

function publicActor(actor) {
  return { id: actor.id, role: actor.role, name: actor.name, email: actor.email };
}

// POST /api/auth/register {name, email, password, role}
router.post(
  '/register',
  wrap(async (req, res) => {
    const body = requireObject(req.body);
    const name = requireString(body, 'name');
    const email = requireString(body, 'email').toLowerCase();
    const password = requireString(body, 'password');
    const role = body.role === undefined ? 'customer' : body.role;
    if (!ROLES.includes(role)) throw badRequest(`Field "role" must be one of ${ROLES.join(', ')}`);
    if (role === 'admin' && !config.evalMode) throw badRequest('Admin accounts cannot be self-registered');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('Field "email" must be a valid email address');
    if (password.length < 6) throw badRequest('Field "password" must be at least 6 characters');
    if (store.actorsByEmail.has(email)) throw conflict('Email already registered', 'EMAIL_TAKEN');

    const actor = createActor({ role, name, email, passwordHash: hashPassword(password) });
    res.status(201).json({ actor: publicActor(actor), token: signToken(actor) });
  })
);

// POST /api/auth/login {email, password}
router.post(
  '/login',
  wrap(async (req, res) => {
    const body = requireObject(req.body);
    const email = requireString(body, 'email').toLowerCase();
    const password = requireString(body, 'password');
    const id = store.actorsByEmail.get(email);
    const actor = id ? store.actors.get(id) : null;
    if (!actor || !verifyPassword(password, actor.passwordHash)) {
      throw unauthorized('Invalid email or password');
    }
    res.json({ actor: publicActor(actor), token: signToken(actor) });
  })
);

module.exports = router;
