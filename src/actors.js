'use strict';

const store = require('./store');
const { geo } = require('./geo');

const PREFIX = { customer: 'cus', restaurant: 'res', rider: 'rid', admin: 'adm' };

function createActor({ role, name, email = null, passwordHash = null, lat = null, lng = null, capacity = 2 }) {
  const actor = {
    id: store.nextId(PREFIX[role] || 'act'),
    role,
    name: name || role,
    email,
    passwordHash,
    lat,
    lng,
    capacity: role === 'rider' ? capacity : undefined,
    online: role === 'rider' && lat != null,
    lastSeenAt: Date.now(),
    activeOrders: new Set(),
    pendingOffers: 0,
    created_at: new Date().toISOString(),
  };
  store.actors.set(actor.id, actor);
  if (email) store.actorsByEmail.set(email.toLowerCase(), actor.id);
  if (role === 'rider' && lat != null && lng != null) geo.upsert(actor.id, lat, lng);
  return actor;
}

module.exports = { createActor };
