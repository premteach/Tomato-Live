'use strict';

const store = require('./store');
const { etaSecondsFor } = require('./eta');

function riderLocation(order) {
  if (!order.rider_id) return null;
  const rider = store.actors.get(order.rider_id);
  if (!rider || rider.lat == null) return null;
  return { lat: rider.lat, lng: rider.lng };
}

// Public order JSON. Always includes id, status and total.
function publicOrder(order) {
  const eta = etaSecondsFor(order);
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    items: order.items,
    payment_status: order.payment_status,
    pickup: order.pickup,
    dropoff: order.dropoff,
    rider_location: riderLocation(order),
    eta_seconds: eta,
    eta_minutes: eta == null ? null : Math.ceil(eta / 60),
    created_at: order.created_at,
    updated_at: order.updated_at,
    history: order.history,
  };
}

// One realtime tracking event (SSE data payload).
function trackEvent(order, type = 'update') {
  const eta = etaSecondsFor(order);
  return {
    type,
    order_id: order.id,
    status: order.status,
    rider_id: order.rider_id,
    rider_location: riderLocation(order),
    eta_seconds: eta,
    eta_minutes: eta == null ? null : Math.ceil(eta / 60),
    at: new Date().toISOString(),
  };
}

module.exports = { publicOrder, trackEvent, riderLocation };
