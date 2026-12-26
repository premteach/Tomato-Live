'use strict';

// Dispatch engine.
//
// Safety story (the walkthrough answer):
//  - Dispatch decisions run in a sequential async queue, never inside an
//    HTTP request, so two READY orders are never matched at the same instant.
//  - An order has at most one PENDING offer at a time.
//  - acceptOffer is a synchronous check-and-set: offer still pending, not
//    expired, order unassigned, rider under capacity — then commit. Node
//    runs it to completion before any other request handler executes, so
//    parallel accepts cannot double-assign an order or overload a rider.
//  - Accepting after the 30s timeout fails with 409 OFFER_EXPIRED; by then
//    the order has already been offered to the next nearest rider.

const config = require('./config');
const store = require('./store');
const { geo } = require('./geo');
const { AsyncQueue } = require('./queue');
const { sse } = require('./sse');
const { trackEvent } = require('./serialize');
const { conflict, notFound, forbidden } = require('./errors');

function touch(order) {
  order.updated_at = new Date().toISOString();
}

const dispatchQueue = new AsyncQueue(async (job) => processDispatch(job.orderId));

function enqueueDispatch(orderId) {
  dispatchQueue.push({ orderId });
}

function isAvailable(rider, now) {
  return (
    rider &&
    rider.role === 'rider' &&
    rider.online &&
    now - rider.lastSeenAt <= config.offlineAfterMs &&
    // Pending offers reserve capacity too, otherwise every order piles onto
    // the single nearest rider and blocks until offers time out.
    rider.activeOrders.size + (rider.pendingOffers || 0) < rider.capacity
  );
}

// Bonus: batching. A rider already carrying an order from the same
// restaurant gets a distance discount, so a second order on the same route
// preferentially goes to them (capacity permitting).
function isBatching(rider, order) {
  for (const activeId of rider.activeOrders) {
    const active = store.orders.get(activeId);
    if (active && active.restaurant_id === order.restaurant_id) return true;
  }
  return false;
}

function findCandidates(order, radiusKm) {
  const now = Date.now();
  return geo
    .nearby(order.pickup.lat, order.pickup.lng, radiusKm)
    .map(({ id, distanceKm }) => ({ rider: store.actors.get(id), distanceKm }))
    .filter(({ rider }) => isAvailable(rider, now) && !order.tried_riders.has(rider.id))
    .map((c) => ({ ...c, score: c.distanceKm * (isBatching(c.rider, order) ? 0.7 : 1) }))
    .sort((a, b) => a.score - b.score);
}

// Bonus: surge-aware assignment. When ready orders outnumber available
// riders, search the full radius immediately instead of expanding slowly.
function surgeFactor() {
  let readyUnassigned = 0;
  for (const order of store.orders.values()) {
    if (order.status === 'READY' && !order.rider_id) readyUnassigned++;
  }
  const now = Date.now();
  let available = 0;
  for (const actor of store.actors.values()) {
    if (isAvailable(actor, now)) available++;
  }
  return readyUnassigned / Math.max(1, available);
}

function processDispatch(orderId) {
  const order = store.orders.get(orderId);
  if (!order || order.status !== 'READY' || order.rider_id) return;
  if (order.pending_offer_id) return; // already waiting on a rider

  const radii =
    surgeFactor() > 1.5
      ? [config.maxDispatchRadiusKm]
      : [config.dispatchRadiusKm, config.dispatchRadiusKm * 2, config.maxDispatchRadiusKm];

  for (const radius of radii) {
    const candidates = findCandidates(order, radius);
    if (candidates.length > 0) {
      createOffer(order, candidates[0].rider);
      return;
    }
  }

  // Nobody available right now. Forget who was tried (they may free up or
  // come back online) and retry shortly; kickWaiting() also re-runs us the
  // moment a rider frees capacity or comes online.
  order.tried_riders.clear();
  scheduleRetry(order);
}

function scheduleRetry(order) {
  if (order.retry_scheduled) return;
  order.retry_scheduled = true;
  const delay = Math.min(5000, 1000 + order.dispatch_attempts * 500);
  order.dispatch_attempts++;
  const timer = setTimeout(() => {
    order.retry_scheduled = false;
    enqueueDispatch(order.id);
  }, delay);
  if (timer.unref) timer.unref();
}

function createOffer(order, rider) {
  const offer = {
    id: store.nextId('off'),
    order_id: order.id,
    rider_id: rider.id,
    status: 'PENDING',
    created_at: new Date().toISOString(),
    expires_at: Date.now() + config.offerTimeoutMs,
    timer: null,
  };
  offer.timer = setTimeout(() => expireOffer(offer.id), config.offerTimeoutMs);
  if (offer.timer.unref) offer.timer.unref();
  store.offers.set(offer.id, offer);
  order.pending_offer_id = offer.id;
  order.tried_riders.add(rider.id);
  rider.pendingOffers = (rider.pendingOffers || 0) + 1;
  touch(order);
  return offer;
}

function settleOffer(offer, status) {
  clearTimeout(offer.timer);
  offer.status = status;
  const rider = store.actors.get(offer.rider_id);
  if (rider) rider.pendingOffers = Math.max(0, (rider.pendingOffers || 0) - 1);
}

function expireOffer(offerId) {
  const offer = store.offers.get(offerId);
  if (!offer || offer.status !== 'PENDING') return;
  settleOffer(offer, 'EXPIRED');
  const order = store.orders.get(offer.order_id);
  if (order && order.pending_offer_id === offer.id) order.pending_offer_id = null;
  if (order && order.status === 'READY' && !order.rider_id) enqueueDispatch(order.id);
}

// Atomic accept. No awaits between the checks and the commit.
function acceptOffer(offerId, riderId) {
  const offer = store.offers.get(offerId);
  if (!offer) throw notFound('Offer not found');
  if (offer.rider_id !== riderId) throw forbidden('Offer belongs to another rider');
  const order = store.orders.get(offer.order_id);

  if (offer.status === 'PENDING' && Date.now() > offer.expires_at) expireOffer(offer.id);
  if (offer.status === 'EXPIRED') {
    throw conflict('Offer expired; the order has moved to the next rider', 'OFFER_EXPIRED');
  }
  if (offer.status !== 'PENDING') {
    throw conflict(`Offer is ${offer.status.toLowerCase()}`, 'OFFER_NOT_PENDING');
  }
  if (!order || order.status !== 'READY') {
    throw conflict('Order is no longer awaiting a rider', 'ORDER_NOT_READY');
  }
  if (order.rider_id) {
    throw conflict('Order already assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
  }
  const rider = store.actors.get(riderId);
  if (rider.activeOrders.size >= rider.capacity) {
    // Do not leave the order blocked behind this offer: cancel it and
    // re-dispatch to another rider immediately.
    settleOffer(offer, 'CANCELLED');
    order.pending_offer_id = null;
    enqueueDispatch(order.id);
    throw conflict('Rider is at capacity', 'RIDER_AT_CAPACITY');
  }

  settleOffer(offer, 'ACCEPTED');
  order.pending_offer_id = null;
  order.rider_id = riderId;
  order.assigned_at = new Date().toISOString();
  rider.activeOrders.add(order.id);
  touch(order);
  sse.publish(order.id, trackEvent(order, 'assigned'));
  return { offer, order };
}

function rejectOffer(offerId, riderId) {
  const offer = store.offers.get(offerId);
  if (!offer) throw notFound('Offer not found');
  if (offer.rider_id !== riderId) throw forbidden('Offer belongs to another rider');
  if (offer.status !== 'PENDING') {
    throw conflict(`Offer is ${offer.status.toLowerCase()}`, 'OFFER_NOT_PENDING');
  }
  settleOffer(offer, 'REJECTED');
  const order = store.orders.get(offer.order_id);
  if (order && order.pending_offer_id === offer.id) order.pending_offer_id = null;
  if (order && order.status === 'READY' && !order.rider_id) enqueueDispatch(order.id);
  return { offer, order };
}

function cancelPendingOffer(order) {
  if (!order.pending_offer_id) return;
  const offer = store.offers.get(order.pending_offer_id);
  if (offer && offer.status === 'PENDING') settleOffer(offer, 'CANCELLED');
  order.pending_offer_id = null;
}

// Free the rider's capacity slot (delivery or cancellation), then give
// waiting READY orders another chance immediately.
function releaseRider(order) {
  if (!order.rider_id) return;
  const rider = store.actors.get(order.rider_id);
  if (rider) rider.activeOrders.delete(order.id);
  kickWaiting();
}

function kickWaiting() {
  for (const order of store.orders.values()) {
    if (order.status === 'READY' && !order.rider_id && !order.pending_offer_id) {
      enqueueDispatch(order.id);
    }
  }
}

// Periodic housekeeping: riders silent for >60s go offline; stale offers
// expire even if their timer was lost.
function sweepOnce() {
  const now = Date.now();
  for (const actor of store.actors.values()) {
    if (actor.role === 'rider' && actor.online && now - actor.lastSeenAt > config.offlineAfterMs) {
      actor.online = false;
    }
  }
  for (const offer of store.offers.values()) {
    if (offer.status === 'PENDING' && now > offer.expires_at) expireOffer(offer.id);
  }
}

function startSweeper() {
  const timer = setInterval(sweepOnce, 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  enqueueDispatch,
  acceptOffer,
  rejectOffer,
  cancelPendingOffer,
  releaseRider,
  kickWaiting,
  surgeFactor,
  sweepOnce,
  startSweeper,
  touch,
};
