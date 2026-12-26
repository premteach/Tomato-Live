'use strict';

const config = require('./config');
const store = require('./store');
const { haversineKm } = require('./geo');

// ETA from straight-line distance at an average urban riding speed.
// Before pickup the target is the restaurant; after pickup, the customer.
function etaSecondsFor(order) {
  if (!order.rider_id) return null;
  const rider = store.actors.get(order.rider_id);
  if (!rider || rider.lat == null || rider.lng == null) return null;
  const target = order.status === 'PICKED_UP' ? order.dropoff : order.pickup;
  if (!target) return null;
  const km = haversineKm({ lat: rider.lat, lng: rider.lng }, target);
  return Math.round((km / config.avgSpeedKmh) * 3600);
}

function riderDistanceKm(order) {
  if (!order.rider_id) return null;
  const rider = store.actors.get(order.rider_id);
  if (!rider || rider.lat == null) return null;
  const target = order.status === 'PICKED_UP' ? order.dropoff : order.pickup;
  if (!target) return null;
  return Math.round(haversineKm({ lat: rider.lat, lng: rider.lng }, target) * 100) / 100;
}

module.exports = { etaSecondsFor, riderDistanceKm };
