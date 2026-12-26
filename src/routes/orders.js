'use strict';

const express = require('express');
const store = require('../store');
const { authRequired, requireRole } = require('../auth');
const { badRequest, forbidden, notFound, conflict, wrap } = require('../errors');
const { requireObject, latLngOrNull } = require('../validate');
const { publicOrder, trackEvent } = require('../serialize');
const { sse } = require('../sse');
const dispatch = require('../dispatch');

const router = express.Router();

// Legal transitions. Anything else is rejected with 409 INVALID_TRANSITION.
const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function getOrderOr404(id) {
  const order = store.orders.get(id);
  if (!order) throw notFound('Order not found');
  return order;
}

function assertCanView(actor, order) {
  if (actor.role === 'admin') return;
  if (actor.role === 'customer' && order.customer_id === actor.id) return;
  if (actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
  if (actor.role === 'rider' && order.rider_id === actor.id) return;
  throw forbidden('You do not have access to this order');
}

function normalizeItems(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('Field "items" must be an array');
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object') throw badRequest(`items[${i}] must be an object`);
    const qty = item.qty === undefined ? 1 : item.qty;
    const price = item.price === undefined ? 0 : item.price;
    if (typeof qty !== 'number' || qty <= 0) throw badRequest(`items[${i}].qty must be a positive number`);
    if (typeof price !== 'number' || price < 0) throw badRequest(`items[${i}].price must be a non-negative number`);
    return { name: typeof item.name === 'string' ? item.name : 'item', qty, price };
  });
}

// POST /api/orders  (customer; Idempotency-Key header supported)
router.post(
  '/',
  authRequired,
  requireRole('customer'),
  wrap(async (req, res) => {
    const idempotencyKey = req.get('idempotency-key');
    if (idempotencyKey) {
      const existingId = store.idempotency.get(`${req.actor.id}:${idempotencyKey}`);
      if (existingId && store.orders.has(existingId)) {
        res.set('Idempotency-Replayed', 'true');
        return res.status(201).json(publicOrder(store.orders.get(existingId)));
      }
    }

    const body = requireObject(req.body);
    const restaurantId = body.restaurant_id || body.restaurantId;
    if (!restaurantId || typeof restaurantId !== 'string') {
      throw badRequest('Field "restaurant_id" is required');
    }
    const restaurant = store.actors.get(restaurantId);
    if (!restaurant || restaurant.role !== 'restaurant') {
      throw badRequest('Field "restaurant_id" does not reference a restaurant');
    }

    const items = normalizeItems(body.items);
    let total;
    if (body.total !== undefined) {
      if (typeof body.total !== 'number' || body.total < 0) {
        throw badRequest('Field "total" must be a non-negative number');
      }
      total = body.total;
    } else {
      total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    }

    const customer = req.actor;
    const dropoff =
      latLngOrNull(body.dropoff, 'dropoff') ||
      latLngOrNull(body.delivery_location, 'delivery_location') ||
      (customer.lat != null ? { lat: customer.lat, lng: customer.lng } : null) ||
      (restaurant.lat != null ? { lat: restaurant.lat, lng: restaurant.lng } : { lat: 0, lng: 0 });
    const pickup =
      restaurant.lat != null ? { lat: restaurant.lat, lng: restaurant.lng } : dropoff;

    const now = new Date().toISOString();
    const order = {
      id: store.nextId('ord'),
      customer_id: customer.id,
      restaurant_id: restaurant.id,
      rider_id: null,
      items,
      total,
      status: 'PLACED',
      payment_status: 'PENDING',
      pickup,
      dropoff,
      pending_offer_id: null,
      tried_riders: new Set(),
      dispatch_attempts: 0,
      retry_scheduled: false,
      created_at: now,
      updated_at: now,
      history: [{ status: 'PLACED', at: now }],
    };
    store.orders.set(order.id, order);
    if (idempotencyKey) store.idempotency.set(`${customer.id}:${idempotencyKey}`, order.id);
    return res.status(201).json(publicOrder(order));
  })
);

// GET /api/orders — orders visible to the caller.
router.get(
  '/',
  authRequired,
  wrap(async (req, res) => {
    const actor = req.actor;
    let orders = [...store.orders.values()];
    if (actor.role === 'customer') orders = orders.filter((o) => o.customer_id === actor.id);
    else if (actor.role === 'restaurant') orders = orders.filter((o) => o.restaurant_id === actor.id);
    else if (actor.role === 'rider') orders = orders.filter((o) => o.rider_id === actor.id);
    if (req.query.status) orders = orders.filter((o) => o.status === req.query.status);
    res.json({ orders: orders.map(publicOrder) });
  })
);

// GET /api/orders/:id
router.get(
  '/:id',
  authRequired,
  wrap(async (req, res) => {
    const order = getOrderOr404(req.params.id);
    assertCanView(req.actor, order);
    res.json(publicOrder(order));
  })
);

function assertCanTransition(actor, order, to) {
  if (actor.role === 'admin') return;
  if ((to === 'ACCEPTED' || to === 'READY') && actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
  if ((to === 'PICKED_UP' || to === 'DELIVERED') && actor.role === 'rider' && order.rider_id === actor.id) return;
  if (
    to === 'CANCELLED' &&
    ((actor.role === 'customer' && order.customer_id === actor.id) ||
      (actor.role === 'restaurant' && order.restaurant_id === actor.id))
  ) {
    return;
  }
  throw forbidden(`Role ${actor.role} cannot move this order to ${to}`);
}

// POST /api/orders/:id/status {status}
router.post(
  '/:id/status',
  authRequired,
  wrap(async (req, res) => {
    const order = getOrderOr404(req.params.id);
    const body = requireObject(req.body);
    const to = body.status || body.to;
    if (typeof to !== 'string' || !(to in TRANSITIONS)) {
      throw badRequest(`Field "status" must be one of ${Object.keys(TRANSITIONS).join(', ')}`);
    }
    const allowed = TRANSITIONS[order.status];
    if (!allowed.includes(to)) {
      throw conflict(
        `Illegal transition ${order.status} -> ${to}. Allowed: ${allowed.join(', ') || 'none'}`,
        'INVALID_TRANSITION'
      );
    }
    assertCanTransition(req.actor, order, to);

    // M6: the restaurant may only accept after payment succeeds.
    if (to === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
      throw conflict('Order cannot be accepted before payment succeeds', 'PAYMENT_REQUIRED');
    }
    if (to === 'PICKED_UP' && !order.rider_id) {
      throw conflict('Order has no assigned rider yet', 'NO_RIDER_ASSIGNED');
    }

    order.status = to;
    const now = new Date().toISOString();
    order.history.push({ status: to, at: now });
    if (to === 'ACCEPTED') order.accepted_at = now;
    if (to === 'READY') order.ready_at = now;
    if (to === 'PICKED_UP') order.picked_up_at = now;
    if (to === 'DELIVERED') order.delivered_at = now;
    if (to === 'CANCELLED') order.cancelled_at = now;
    dispatch.touch(order);
    sse.publish(order.id, trackEvent(order, 'status'));

    if (to === 'READY') dispatch.enqueueDispatch(order.id);
    if (to === 'DELIVERED') dispatch.releaseRider(order);
    if (to === 'CANCELLED') {
      dispatch.cancelPendingOffer(order);
      dispatch.releaseRider(order);
    }

    res.json(publicOrder(order));
  })
);

// GET /api/orders/:id/track — SSE live tracking (status, rider location, ETA).
router.get(
  '/:id/track',
  authRequired,
  wrap(async (req, res) => {
    const order = getOrderOr404(req.params.id);
    assertCanView(req.actor, order);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(trackEvent(order, 'snapshot'))}\n\n`);
    sse.subscribe(order.id, res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 15000);
    if (heartbeat.unref) heartbeat.unref();
    req.on('close', () => clearInterval(heartbeat));
  })
);

module.exports = router;
