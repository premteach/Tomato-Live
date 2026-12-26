'use strict';

const express = require('express');
const config = require('./config');
const store = require('./store');
const { errorHandler, notFound } = require('./errors');
const { authRequired, requireRole } = require('./auth');
const dispatch = require('./dispatch');
const { openapiSpec } = require('./openapi');

function cors(req, res, next) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Signature');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
}

// Bonus: rate limiting. Per-token fixed window (per-IP when unauthenticated),
// generous enough for 100 riders pinging every 5s and 300 orders in 2 minutes.
const buckets = new Map();
function rateLimit(req, res, next) {
  if (req.path.endsWith('/track')) return next(); // long-lived SSE
  const auth = req.get('authorization') || '';
  const key = auth ? `tok:${auth.slice(-24)}` : `ip:${req.ip}`;
  const limit =
    req.path.startsWith('/payments') || req.path.startsWith('/eval')
      ? config.rateLimitPerMin * 5
      : config.rateLimitPerMin;
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= 60000) {
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
    if (buckets.size > 10000) {
      for (const [k, b] of buckets) if (now - b.start >= 60000) buckets.delete(k);
    }
  }
  bucket.count++;
  if (bucket.count > limit) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
  }
  return next();
}

const swaggerHtml = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Tomato Delivery API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/openapi.json', dom_id: '#ui' });</script>
<noscript>OpenAPI spec: <a href="/openapi.json">/openapi.json</a></noscript>
</body></html>`;

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors);
  // Keep the raw body: payment webhook signatures are computed over it.
  app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
  app.use('/api', rateLimit);

  app.get('/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/', (req, res) => {
    if (req.accepts(['html', 'json']) === 'json') {
      return res.json({ name: 'tomato-delivery-backend', docs: '/docs', openapi: '/openapi.json' });
    }
    return res.type('html').send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Tomato Live — Order Dispatch & Live Tracking Backend</title>
<style>body{font-family:system-ui,sans-serif;margin:3rem auto;max-width:640px;padding:0 1rem;color:#1a1a1a}
h1{font-size:1.6rem}.ok{color:#15803d;font-weight:600}a{color:#b91c1c}</style></head>
<body><h1>Tomato Live</h1>
<p>Order dispatch and live tracking backend. <span class="ok">Status: running</span></p>
<p>This is an API service — there is no web frontend. The API is what gets tested.</p>
<ul>
<li><a href="/docs">API documentation (Swagger UI)</a></li>
<li><a href="/openapi.json">OpenAPI spec</a></li>
<li><a href="/health">Health check</a></li>
</ul>
<p>Order API, async dispatch worker, rider location ingestion, SSE live tracking with ETA,
signed payment webhooks, and grounded AI support.</p>
</body></html>`);
  });
  app.get('/openapi.json', (req, res) => res.json(openapiSpec));
  app.get('/docs', (req, res) => res.type('html').send(swaggerHtml));

  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/orders', require('./routes/orders'));
  app.use('/api/riders', require('./routes/riders'));
  app.use('/api/payments', require('./routes/payments'));
  app.use('/api/support', require('./routes/support'));
  app.use('/api/eval', require('./routes/eval'));

  app.get('/api/admin/stats', authRequired, requireRole('admin'), (req, res) => {
    const ordersByStatus = {};
    for (const order of store.orders.values()) {
      ordersByStatus[order.status] = (ordersByStatus[order.status] || 0) + 1;
    }
    let ridersOnline = 0;
    let ridersTotal = 0;
    for (const actor of store.actors.values()) {
      if (actor.role === 'rider') {
        ridersTotal++;
        if (actor.online) ridersOnline++;
      }
    }
    let pendingOffers = 0;
    for (const offer of store.offers.values()) if (offer.status === 'PENDING') pendingOffers++;
    res.json({
      orders_by_status: ordersByStatus,
      riders_online: ridersOnline,
      riders_total: ridersTotal,
      pending_offers: pendingOffers,
      surge_factor: Math.round(dispatch.surgeFactor() * 100) / 100,
    });
  });

  app.use((req, res, next) => next(notFound('Route not found')));
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
