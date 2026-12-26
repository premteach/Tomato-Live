'use strict';

const express = require('express');
const config = require('../config');
const { createActor } = require('../actors');
const { signToken } = require('../auth');
const { notFound, wrap } = require('../errors');
const { requireObject, latLngOrNull } = require('../validate');

const router = express.Router();

function count(body, field) {
  const value = body[field] === undefined ? 0 : body[field];
  if (!Number.isInteger(value) || value < 0 || value > 1000) {
    const { badRequest } = require('../errors');
    throw badRequest(`Field "${field}" must be an integer between 0 and 1000`);
  }
  return value;
}

// Small random offset (~±1 km) so actors are near, not on top of, each other.
function jitter() {
  return (Math.random() - 0.5) * 0.02;
}

// POST /api/eval/actors — test hooks, only when EVAL_MODE=true.
// {riders, restaurants, customers, near:{lat,lng}, rider_capacity}
router.post(
  '/actors',
  wrap(async (req, res) => {
    if (!config.evalMode) throw notFound('Not found');
    const body = requireObject(req.body || {});
    const riderCount = count(body, 'riders');
    const restaurantCount = count(body, 'restaurants');
    const customerCount = count(body, 'customers');
    const near = latLngOrNull(body.near, 'near') || { lat: 28.6139, lng: 77.209 };
    let capacity = body.rider_capacity === undefined ? 2 : body.rider_capacity;
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10) {
      const { badRequest } = require('../errors');
      throw badRequest('Field "rider_capacity" must be an integer between 1 and 10');
    }

    const riders = [];
    for (let i = 0; i < riderCount; i++) {
      const actor = createActor({
        role: 'rider',
        name: `Rider ${i + 1}`,
        lat: near.lat + jitter(),
        lng: near.lng + jitter(),
        capacity,
      });
      riders.push({ id: actor.id, token: signToken(actor), capacity: actor.capacity });
    }
    const restaurants = [];
    for (let i = 0; i < restaurantCount; i++) {
      const actor = createActor({
        role: 'restaurant',
        name: `Restaurant ${i + 1}`,
        lat: near.lat + jitter(),
        lng: near.lng + jitter(),
      });
      restaurants.push({ id: actor.id, token: signToken(actor) });
    }
    const customers = [];
    for (let i = 0; i < customerCount; i++) {
      const actor = createActor({
        role: 'customer',
        name: `Customer ${i + 1}`,
        lat: near.lat + jitter(),
        lng: near.lng + jitter(),
      });
      customers.push({ id: actor.id, token: signToken(actor) });
    }

    res.status(201).json({ riders, restaurants, customers });
  })
);

module.exports = router;
