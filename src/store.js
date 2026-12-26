'use strict';

// In-memory data store behind a small repository-style surface.
// One deployable, one process: every check-and-set below runs synchronously,
// which is what makes offer acceptance atomic (see dispatch.js).
// For multi-instance production this maps to Postgres/Redis with conditional
// updates; the module boundary is where that swap happens.
const store = {
  actors: new Map(), // id -> {id, role, name, email, passwordHash, lat, lng, capacity, online, lastSeenAt, activeOrders:Set}
  actorsByEmail: new Map(),
  orders: new Map(), // id -> order
  offers: new Map(), // id -> offer
  idempotency: new Map(), // `${customerId}:${key}` -> orderId
  webhookEvents: new Set(), // processed payment event ids
  counters: {},

  nextId(prefix) {
    this.counters[prefix] = (this.counters[prefix] || 0) + 1;
    return `${prefix}_${this.counters[prefix]}`;
  },

  reset() {
    this.actors.clear();
    this.actorsByEmail.clear();
    this.orders.clear();
    this.offers.clear();
    this.idempotency.clear();
    this.webhookEvents.clear();
    this.counters = {};
  },
};

module.exports = store;
