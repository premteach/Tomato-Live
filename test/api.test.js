'use strict';

// Integration tests, including dispatch races (G1).
process.env.EVAL_MODE = 'true';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const config = require('../src/config');
config.evalMode = true;
const store = require('../src/store');
const { geo } = require('../src/geo');
const { sse } = require('../src/sse');
const dispatch = require('../src/dispatch');
const { createApp } = require('../src/app');

let server;
let base;

before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  dispatch.startSweeper();
});
after(() => server.close());
beforeEach(() => {
  store.reset();
  geo.clear();
  sse.clear();
  config.offerTimeoutMs = 30000;
  config.rateLimitPerMin = 1200;
});

async function req(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, headers: res.headers };
}

async function actors(riders = 2, restaurants = 1, customers = 1, capacity = 2) {
  const r = await req('POST', '/api/eval/actors', {
    body: { riders, restaurants, customers, near: { lat: 28.6139, lng: 77.209 }, rider_capacity: capacity },
  });
  assert.equal(r.status, 201);
  return r.json;
}

function signWebhook(event, secret = config.webhookSecret, t = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(event);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return { raw, header: `t=${t},v1=${v1}` };
}

async function pay(orderId, amount = 499, eventId = `evt_${orderId}`) {
  const { raw, header } = signWebhook({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const res = await fetch(base + '/api/payments/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': header },
    body: raw,
  });
  return { status: res.status, json: await res.json() };
}

async function createOrder(customer, restaurant, total = 499, key) {
  return req('POST', '/api/orders', {
    token: customer.token,
    body: { restaurant_id: restaurant.id, items: [{ name: 'Biryani', qty: 1, price: total }], total },
    headers: key ? { 'idempotency-key': key } : {},
  });
}

async function readyOrder(customer, restaurant) {
  const created = await createOrder(customer, restaurant);
  assert.equal(created.status, 201);
  const order = created.json;
  assert.equal((await pay(order.id, order.total)).status, 200);
  let r = await req('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } });
  assert.equal(r.status, 200);
  r = await req('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
  assert.equal(r.status, 200);
  return order;
}

async function waitFor(fn, timeoutMs = 4000, step = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, step));
  }
  return null;
}

async function offerFor(rider) {
  const r = await req('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  assert.equal(r.status, 200);
  return r.json.offers[0] || null;
}

test('eval actors shape, auth and roles', async () => {
  const a = await actors(2, 1, 1, 2);
  assert.equal(a.riders.length, 2);
  assert.equal(a.riders[0].capacity, 2);
  assert.ok(a.riders[0].token && a.restaurants[0].token && a.customers[0].token);

  // No token -> 401 in shared error format
  let r = await req('GET', '/api/orders');
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, 'UNAUTHORIZED');

  // Rider cannot create orders -> 403
  r = await req('POST', '/api/orders', { token: a.riders[0].token, body: { restaurant_id: a.restaurants[0].id } });
  assert.equal(r.status, 403);

  // Docs are served
  const docs = await fetch(base + '/docs');
  assert.equal(docs.status, 200);
  const spec = await (await fetch(base + '/openapi.json')).json();
  assert.ok(spec.paths['/api/orders'] && spec.paths['/api/orders/{id}/track']);
});

test('idempotent order creation: same key, same order, no duplicate', async () => {
  const a = await actors(0, 1, 1);
  const first = await createOrder(a.customers[0], a.restaurants[0], 499, 'key-1');
  const replay = await createOrder(a.customers[0], a.restaurants[0], 499, 'key-1');
  const other = await createOrder(a.customers[0], a.restaurants[0], 499, 'key-2');
  assert.equal(first.status, 201);
  assert.equal(replay.json.id, first.json.id);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true');
  assert.notEqual(other.json.id, first.json.id);
  assert.equal(store.orders.size, 2);
  assert.equal(first.json.status, 'PLACED');
  assert.equal(first.json.total, 499);
});

test('state machine: illegal transitions and payment gate', async () => {
  const a = await actors(1, 1, 1);
  const created = await createOrder(a.customers[0], a.restaurants[0]);
  const order = created.json;

  // PLACED -> DELIVERED is illegal
  let r = await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'DELIVERED' } });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'INVALID_TRANSITION');

  // Accept before payment is rejected
  r = await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, 'PAYMENT_REQUIRED');

  // Customer cannot accept their own order
  await pay(order.id);
  r = await req('POST', `/api/orders/${order.id}/status`, { token: a.customers[0].token, body: { status: 'ACCEPTED' } });
  assert.equal(r.status, 403);

  // Legal path works
  r = await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'ACCEPTED');
});

test('payment webhook: forged rejected, replay idempotent', async () => {
  const a = await actors(0, 1, 1);
  const order = (await createOrder(a.customers[0], a.restaurants[0])).json;

  // Forged signature
  const forged = signWebhook(
    { id: 'evt_forged', type: 'payment.succeeded', data: { order_id: order.id, amount: 499 } },
    'wrong-secret'
  );
  let res = await fetch(base + '/api/payments/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': forged.header },
    body: forged.raw,
  });
  assert.equal(res.status, 400);
  assert.equal(store.orders.get(order.id).payment_status, 'PENDING');

  // Valid, then replayed
  const first = await pay(order.id, 499, 'evt_1');
  assert.equal(first.status, 200);
  assert.equal(store.orders.get(order.id).payment_status, 'SUCCEEDED');
  const replay = await pay(order.id, 499, 'evt_1');
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);
});

test('dispatch happy path: nearest rider offered, accept, pickup, deliver', async () => {
  const a = await actors(2, 1, 1);
  const order = await readyOrder(a.customers[0], a.restaurants[0]);

  const offered = await waitFor(async () => {
    for (const rider of a.riders) {
      const offer = await offerFor(rider);
      if (offer) return { rider, offer };
    }
    return null;
  });
  assert.ok(offered, 'an offer should arrive');
  assert.equal(offered.offer.order_id, order.id);

  const accept = await req('POST', `/api/riders/${offered.rider.id}/offers/${offered.offer.offer_id}/accept`, {
    token: offered.rider.token,
  });
  assert.equal(accept.status, 200);
  assert.equal(accept.json.order.rider_id, offered.rider.id);
  assert.ok(accept.json.order.eta_seconds != null, 'ETA present after assignment');

  let r = await req('POST', `/api/orders/${order.id}/status`, { token: offered.rider.token, body: { status: 'PICKED_UP' } });
  assert.equal(r.status, 200);
  r = await req('POST', `/api/orders/${order.id}/status`, { token: offered.rider.token, body: { status: 'DELIVERED' } });
  assert.equal(r.status, 200);
  assert.equal(store.actors.get(offered.rider.id).activeOrders.size, 0, 'capacity freed after delivery');
});

test('race: parallel accepts of one offer assign exactly once', async () => {
  const a = await actors(2, 1, 1);
  const order = await readyOrder(a.customers[0], a.restaurants[0]);
  const offered = await waitFor(async () => {
    for (const rider of a.riders) {
      const offer = await offerFor(rider);
      if (offer) return { rider, offer };
    }
    return null;
  });
  assert.ok(offered);

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      req('POST', `/api/riders/${offered.rider.id}/offers/${offered.offer.offer_id}/accept`, { token: offered.rider.token })
    )
  );
  assert.equal(results.filter((r) => r.status === 200).length, 1, 'exactly one accept wins');
  assert.equal(results.filter((r) => r.status === 409).length, 9);
  assert.equal(store.orders.get(order.id).rider_id, offered.rider.id);
  assert.equal(store.actors.get(offered.rider.id).activeOrders.size, 1);
});

test('race: parallel dispatch never double-assigns or exceeds capacity', async () => {
  const a = await actors(5, 1, 1, 2); // 5 riders x capacity 2 = 10 slots
  const orders = [];
  for (let i = 0; i < 20; i++) orders.push(await readyOrder(a.customers[0], a.restaurants[0]));

  const assignment = new Map(); // orderId -> riderId
  const riderLoad = new Map();
  for (let round = 0; round < 60 && assignment.size < 10; round++) {
    await Promise.all(
      a.riders.map(async (rider) => {
        const offer = await offerFor(rider);
        if (!offer) return;
        const res = await req('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
        if (res.status === 200) {
          assert.ok(!assignment.has(offer.order_id), `order ${offer.order_id} assigned twice`);
          assignment.set(offer.order_id, rider.id);
          riderLoad.set(rider.id, (riderLoad.get(rider.id) || 0) + 1);
        }
      })
    );
    await new Promise((r) => setTimeout(r, 30));
  }

  assert.equal(assignment.size, 10, 'all 10 capacity slots filled, rest wait');
  for (const load of riderLoad.values()) assert.ok(load <= 2, 'capacity respected');
  for (const [orderId, riderId] of assignment) {
    assert.equal(store.orders.get(orderId).rider_id, riderId);
  }
});

test('offer timeout moves to next rider; late accept is 409', async () => {
  config.offerTimeoutMs = 300;
  const a = await actors(2, 1, 1);
  const order = await readyOrder(a.customers[0], a.restaurants[0]);

  const first = await waitFor(async () => {
    for (const rider of a.riders) {
      const offer = await offerFor(rider);
      if (offer) return { rider, offer };
    }
    return null;
  });
  assert.ok(first);
  const other = a.riders.find((r) => r.id !== first.rider.id);

  const second = await waitFor(async () => {
    const offer = await offerFor(other);
    return offer ? { rider: other, offer } : null;
  });
  assert.ok(second, 'offer should move to the next rider after timeout');
  assert.equal(second.offer.order_id, order.id);

  const late = await req('POST', `/api/riders/${first.rider.id}/offers/${first.offer.offer_id}/accept`, {
    token: first.rider.token,
  });
  assert.equal(late.status, 409);
  assert.equal(late.json.error.code, 'OFFER_EXPIRED');
});

test('capacity: a full rider is not offered more orders', async () => {
  const a = await actors(1, 1, 1, 1); // one rider, capacity 1
  const first = await readyOrder(a.customers[0], a.restaurants[0]);
  const offer = await waitFor(() => offerFor(a.riders[0]));
  assert.ok(offer);
  const accept = await req('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/accept`, {
    token: a.riders[0].token,
  });
  assert.equal(accept.status, 200);

  const second = await readyOrder(a.customers[0], a.restaurants[0]);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await offerFor(a.riders[0]), null, 'full rider gets no new offer');
  assert.equal(store.orders.get(second.id).rider_id, null);
  void first;
});

test('offline detection: silent rider goes offline and gets no offers until ping', async () => {
  const a = await actors(1, 1, 1);
  const riderActor = store.actors.get(a.riders[0].id);
  riderActor.lastSeenAt = Date.now() - 120000; // silent for 2 minutes
  dispatch.sweepOnce();
  assert.equal(riderActor.online, false);

  const order = await readyOrder(a.customers[0], a.restaurants[0]);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(await offerFor(a.riders[0]), null);

  // Ping brings the rider back online and dispatch retries immediately.
  const ping = await req('POST', `/api/riders/${a.riders[0].id}/location`, {
    token: a.riders[0].token,
    body: { lat: 28.6139, lng: 77.209 },
  });
  assert.equal(ping.status, 200);
  const offer = await waitFor(() => offerFor(a.riders[0]));
  assert.ok(offer, 'offer arrives after rider comes back online');
  assert.equal(offer.order_id, order.id);
});

test('SSE tracking: snapshot then live status events with ETA', async () => {
  const a = await actors(1, 1, 1);
  const order = (await createOrder(a.customers[0], a.restaurants[0])).json;

  const controller = new AbortController();
  const res = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`, {
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function readUntil(needle, timeoutMs = 4000) {
    const start = Date.now();
    while (!buffer.includes(needle) && Date.now() - start < timeoutMs) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    return buffer.includes(needle);
  }

  assert.ok(await readUntil('"snapshot"'), 'snapshot event arrives');
  assert.ok(buffer.includes('"PLACED"'));

  await pay(order.id);
  await req('POST', `/api/orders/${order.id}/status`, { token: a.restaurants[0].token, body: { status: 'ACCEPTED' } });
  assert.ok(await readUntil('"ACCEPTED"'), 'status event arrives live');

  controller.abort();
});

test('AI support: grounded answers, delay classification, no invented status', async () => {
  const a = await actors(1, 1, 1);
  const order = await readyOrder(a.customers[0], a.restaurants[0]);
  const offer = await waitFor(() => offerFor(a.riders[0]));
  await req('POST', `/api/riders/${a.riders[0].id}/offers/${offer.offer_id}/accept`, { token: a.riders[0].token });

  let r = await req('POST', '/api/support/ask', {
    token: a.customers[0].token,
    body: { order_id: order.id, question: 'Where is my order?' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'READY');
  assert.match(r.json.answer, /rider/i);
  assert.ok(r.json.tools_used.includes('get_order'));

  r = await req('POST', '/api/support/ask', {
    token: a.customers[0].token,
    body: { order_id: order.id, question: 'Why is it late?' },
  });
  assert.equal(r.json.delay_reason, 'RIDER_TO_RESTAURANT');

  r = await req('POST', '/api/support/ask', {
    token: a.customers[0].token,
    body: { order_id: 'ord_9999', question: 'Where is my order?' },
  });
  assert.equal(r.status, 404, 'unknown order is never invented');
});

test('rate limiting returns 429 in shared error format', async () => {
  const a = await actors(0, 0, 1);
  config.rateLimitPerMin = 3;
  let last;
  for (let i = 0; i < 6; i++) {
    last = await req('GET', '/api/orders', { token: a.customers[0].token });
  }
  assert.equal(last.status, 429);
  assert.equal(last.json.error.code, 'RATE_LIMITED');
});
