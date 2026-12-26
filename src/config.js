'use strict';

function int(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}
function float(value, fallback) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

// Single mutable config object. Tests may tweak fields (e.g. offerTimeoutMs)
// before exercising the app; production values come from the environment.
const config = {
  port: int(process.env.PORT, 3000),
  jwtSecret: process.env.JWT_SECRET || 'dev-jwt-secret-change-me',
  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalMode: process.env.EVAL_MODE === 'true',
  offerTimeoutMs: int(process.env.OFFER_TIMEOUT_MS, 30000),
  offlineAfterMs: int(process.env.OFFLINE_AFTER_MS, 60000),
  dispatchRadiusKm: float(process.env.DISPATCH_RADIUS_KM, 5),
  maxDispatchRadiusKm: float(process.env.MAX_DISPATCH_RADIUS_KM, 25),
  avgSpeedKmh: float(process.env.AVG_SPEED_KMH, 25),
  rateLimitPerMin: int(process.env.RATE_LIMIT_PER_MIN, 1200),
  webhookTimestampToleranceSec: 300,
};

module.exports = config;
