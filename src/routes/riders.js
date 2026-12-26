'use strict';

const express = require('express');
const config = require('../config');
const store = require('../store');
const { geo } = require('../geo');
const { authRequired } = require('../auth');
const { forbidden, notFound, wrap } = require('../errors');
const { requireObject, requireLatLng } = require('../validate');
const { publicOrder, trackEvent } = require('../serialize');
const { sse } = require('../sse');
const dispatch = require('../dispatch');

const router = express.Router();

function getRiderOr404(id) {
  const rider = store.actors.get(id);
  if (!rider || rider.role !== 'rider') throw notFound('Rider not found');
  return rider;
}

function assertSelfOrAdmin(req, riderId) {
  if (req.actor.role === 'admin') return;
  if (req.actor.role === 'rider' && req.actor.id === riderId) return;
  throw forbidden('Riders can only access their own resources');
}

// POST /api/riders/:id/location {lat, lng} — high-frequency pings (every ~5s).
// O(1) grid-index upsert; also the rider's heartbeat for offline detection.
router.post(
  '/:id/location',
  authRequired,
  wrap(async (req, res) => {
    const rider = getRiderOr404(req.params.id);
    assertSelfOrAdmin(req, rider.id);
    const { lat, lng } = requireLatLng(requireObject(req.body));

    const wasOffline = !rider.online;
    rider.lat = lat;
    rider.lng = lng;
    rider.online = true;
    rider.lastSeenAt = Date.now();
    geo.upsert(rider.id, lat, lng);

    // Live tracking: push location + fresh ETA to every order this rider carries.
    for (const orderId of rider.activeOrders) {
      const order = store.orders.get(orderId);
      if (order) sse.publish(order.id, trackEvent(order, 'location'));
    }
    if (wasOffline) dispatch.kickWaiting();

    res.json({ ok: true, rider_id: rider.id, online: true, location: { lat, lng } });
  })
);

// GET /api/riders/:id/offers -> {offers: [{offer_id, order_id}]}
router.get(
  '/:id/offers',
  authRequired,
  wrap(async (req, res) => {
    const rider = getRiderOr404(req.params.id);
    assertSelfOrAdmin(req, rider.id);
    const now = Date.now();
    const offers = [];
    for (const offer of store.offers.values()) {
      if (offer.rider_id !== rider.id || offer.status !== 'PENDING') continue;
      if (now > offer.expires_at) continue; // sweeper will expire it formally
      offers.push({
        offer_id: offer.id,
        order_id: offer.order_id,
        expires_at: new Date(offer.expires_at).toISOString(),
        expires_in_seconds: Math.max(0, Math.round((offer.expires_at - now) / 1000)),
      });
    }
    res.json({ offers });
  })
);

// POST /api/riders/:id/offers/:offerId/accept
router.post(
  '/:id/offers/:offerId/accept',
  authRequired,
  wrap(async (req, res) => {
    const rider = getRiderOr404(req.params.id);
    assertSelfOrAdmin(req, rider.id);
    const { offer, order } = dispatch.acceptOffer(req.params.offerId, rider.id);
    res.json({ accepted: true, offer_id: offer.id, order_id: order.id, order: publicOrder(order) });
  })
);

// POST /api/riders/:id/offers/:offerId/reject
router.post(
  '/:id/offers/:offerId/reject',
  authRequired,
  wrap(async (req, res) => {
    const rider = getRiderOr404(req.params.id);
    assertSelfOrAdmin(req, rider.id);
    const { offer, order } = dispatch.rejectOffer(req.params.offerId, rider.id);
    res.json({ rejected: true, offer_id: offer.id, order_id: order ? order.id : null });
  })
);

// Keep config referenced for future per-route tuning (offline window etc.).
void config;

module.exports = router;
