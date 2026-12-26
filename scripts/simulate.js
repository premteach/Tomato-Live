'use strict';

// Simulator (G2): creates N orders and M moving riders against a running
// server (EVAL_MODE=true), drives every order to DELIVERED, and asserts the
// dispatch invariants: no order assigned to two riders, no rider over
// capacity. Usage:
//   EVAL_MODE=true npm start            # terminal 1
//   npm run simulate                    # terminal 2 (200 orders, 100 riders)
//   ORDERS=300 RIDERS=100 npm run simulate
// Env: BASE_URL, ORDERS, RIDERS, RESTAURANTS, CUSTOMERS, CAPACITY,
//      WEBHOOK_SECRET, TIMEOUT_SEC

const crypto = require('crypto');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const ORDERS = Number(process.env.ORDERS || 200);
const RIDERS = Number(process.env.RIDERS || 100);
const RESTAURANTS = Number(process.env.RESTAURANTS || 10);
const CUSTOMERS = Number(process.env.CUSTOMERS || 50);
const CAPACITY = Number(process.env.CAPACITY || 2);
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const TIMEOUT_SEC = Number(process.env.TIMEOUT_SEC || 180);
const NEAR = { lat: 28.6139, lng: 77.209 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = () => (Math.random() - 0.5) * 0.02;

async function req(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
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
  return { status: res.status, json };
}

async function pay(orderId, amount) {
  const event = { id: `evt_sim_${orderId}`, type: 'payment.succeeded', data: { order_id: orderId, amount } };
  const raw = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  const res = await fetch(BASE + '/api/payments/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}` },
    body: raw,
  });
  if (res.status !== 200) throw new Error(`webhook failed for ${orderId}: ${res.status}`);
}

const stats = {
  created: 0,
  assigned: 0,
  delivered: 0,
  doubleAssignments: 0,
  capacityViolations: 0,
  acceptConflicts: 0,
};
const assignment = new Map(); // orderId -> riderId

async function moveRider(agent, target, steps = 4) {
  const from = { ...agent.pos };
  for (let i = 1; i <= steps; i++) {
    agent.pos = {
      lat: from.lat + ((target.lat - from.lat) * i) / steps,
      lng: from.lng + ((target.lng - from.lng) * i) / steps,
    };
    await req('POST', `/api/riders/${agent.rider.id}/location`, { token: agent.rider.token, body: agent.pos });
    await sleep(120);
  }
}

async function processOrder(agent, orderId) {
  const got = await req('GET', `/api/orders/${orderId}`, { token: agent.rider.token });
  if (got.status !== 200) return;
  const order = got.json;
  await moveRider(agent, order.pickup);
  await req('POST', `/api/orders/${orderId}/status`, { token: agent.rider.token, body: { status: 'PICKED_UP' } });
  await moveRider(agent, order.dropoff);
  const done = await req('POST', `/api/orders/${orderId}/status`, {
    token: agent.rider.token,
    body: { status: 'DELIVERED' },
  });
  if (done.status === 200) stats.delivered++;
  agent.load--;
}

async function riderAgent(rider, stopFlag) {
  const agent = {
    rider,
    pos: { lat: NEAR.lat + jitter(), lng: NEAR.lng + jitter() },
    load: 0,
    queue: [],
    busy: false,
  };
  await req('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: agent.pos });

  while (!stopFlag.done) {
    // Accept any pending offers (server enforces capacity atomically).
    const offersRes = await req('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    for (const offer of offersRes.json?.offers || []) {
      const res = await req('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { token: rider.token });
      if (res.status === 200) {
        if (assignment.has(offer.order_id)) stats.doubleAssignments++;
        assignment.set(offer.order_id, rider.id);
        stats.assigned++;
        agent.load++;
        if (agent.load > CAPACITY) stats.capacityViolations++;
        agent.queue.push(offer.order_id);
      } else if (res.status === 409) {
        stats.acceptConflicts++;
      }
    }
    if (!agent.busy && agent.queue.length > 0) {
      agent.busy = true;
      const orderId = agent.queue.shift();
      processOrder(agent, orderId)
        .catch((e) => console.error('rider process error', e.message))
        .finally(() => {
          agent.busy = false;
        });
    }
    // Heartbeat ping so the rider never looks offline while waiting.
    if (!agent.busy) {
      await req('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: agent.pos });
    }
    await sleep(250);
  }
}

async function createAndReadyOrder(i, customers, restaurants) {
  const customer = customers[i % customers.length];
  const restaurant = restaurants[i % restaurants.length];
  const total = 199 + Math.floor(Math.random() * 600);
  const created = await req('POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': `sim-${Date.now()}-${i}` },
    body: {
      restaurant_id: restaurant.id,
      items: [{ name: 'Thali', qty: 1, price: total }],
      total,
      dropoff: { lat: NEAR.lat + jitter(), lng: NEAR.lng + jitter() },
    },
  });
  if (created.status !== 201) throw new Error(`order create failed: ${created.status} ${JSON.stringify(created.json)}`);
  const order = created.json;
  stats.created++;
  await pay(order.id, total);
  await req('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'ACCEPTED' } });
  await req('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status: 'READY' } });
}

async function pool(items, size, fn) {
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

async function main() {
  const started = Date.now();
  const actorsRes = await req('POST', '/api/eval/actors', {
    body: { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: NEAR, rider_capacity: CAPACITY },
  });
  if (actorsRes.status !== 201) {
    console.error('eval/actors failed (is EVAL_MODE=true?):', actorsRes.status, actorsRes.json);
    process.exit(1);
  }
  const { riders, restaurants, customers } = actorsRes.json;
  console.log(`Simulating ${ORDERS} orders, ${RIDERS} riders (capacity ${CAPACITY}) against ${BASE}`);

  const stopFlag = { done: false };
  const agents = riders.map((rider) => riderAgent(rider, stopFlag).catch((e) => console.error('agent error', e.message)));

  await pool(
    Array.from({ length: ORDERS }, (_, i) => i),
    25,
    (i) => createAndReadyOrder(i, customers, restaurants)
  );
  console.log(`All ${stats.created} orders created, paid and READY in ${((Date.now() - started) / 1000).toFixed(1)}s`);

  const deadline = Date.now() + TIMEOUT_SEC * 1000;
  while (stats.delivered < ORDERS && Date.now() < deadline) {
    await sleep(1000);
    console.log(`  assigned=${stats.assigned} delivered=${stats.delivered}/${ORDERS}`);
  }
  stopFlag.done = true;
  await Promise.race([Promise.all(agents), sleep(2000)]);

  const seconds = (Date.now() - started) / 1000;
  console.log(
    JSON.stringify(
      {
        orders: ORDERS,
        riders: RIDERS,
        created: stats.created,
        assigned: stats.assigned,
        delivered: stats.delivered,
        double_assignments: stats.doubleAssignments,
        capacity_violations: stats.capacityViolations,
        accept_conflicts: stats.acceptConflicts,
        seconds: Math.round(seconds * 10) / 10,
      },
      null,
      2
    )
  );
  const ok = stats.delivered === ORDERS && stats.doubleAssignments === 0 && stats.capacityViolations === 0;
  console.log(ok ? 'SIMULATION PASSED: zero double assignment, capacity respected.' : 'SIMULATION FAILED');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
