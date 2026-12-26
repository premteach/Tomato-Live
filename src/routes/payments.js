'use strict';

const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const store = require('../store');
const { badRequest, wrap } = require('../errors');
const { trackEvent } = require('../serialize');
const { sse } = require('../sse');
const dispatch = require('../dispatch');

const router = express.Router();

// POST /api/payments/webhook
// Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
// Forged signatures and stale timestamps are rejected; replays of an
// already-processed event id are acknowledged without re-processing.
router.post(
  '/webhook',
  wrap(async (req, res) => {
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
    const signatureHeader = req.get('x-signature') || '';
    const parts = Object.fromEntries(
      signatureHeader.split(',').map((p) => {
        const idx = p.indexOf('=');
        return idx === -1 ? [p.trim(), ''] : [p.slice(0, idx).trim(), p.slice(idx + 1).trim()];
      })
    );
    const timestamp = Number.parseInt(parts.t, 10);
    const signature = parts.v1 || '';
    if (!Number.isFinite(timestamp) || !signature) {
      throw badRequest('Missing or malformed X-Signature header', 'INVALID_SIGNATURE');
    }
    const ageSec = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
    if (ageSec > config.webhookTimestampToleranceSec) {
      throw badRequest('Webhook timestamp outside tolerance window', 'STALE_WEBHOOK');
    }
    const expected = crypto
      .createHmac('sha256', config.webhookSecret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    const given = Buffer.from(signature, 'hex');
    const wanted = Buffer.from(expected, 'hex');
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
      throw badRequest('Signature verification failed', 'INVALID_SIGNATURE');
    }

    let event;
    try {
      event = JSON.parse(rawBody);
    } catch {
      throw badRequest('Webhook body is not valid JSON');
    }
    if (!event || typeof event.id !== 'string' || typeof event.type !== 'string') {
      throw badRequest('Webhook event must include string id and type');
    }

    // Idempotent processing: a replayed event changes nothing.
    if (store.webhookEvents.has(event.id)) {
      return res.json({ received: true, duplicate: true });
    }
    store.webhookEvents.add(event.id);

    if (event.type !== 'payment.succeeded') {
      return res.json({ received: true, ignored: true });
    }
    const orderId = event.data && event.data.order_id;
    const order = orderId ? store.orders.get(orderId) : null;
    if (!order) {
      // Acknowledge so the provider stops retrying; nothing to apply it to.
      return res.json({ received: true, ignored: true });
    }

    if (order.payment_status !== 'SUCCEEDED') {
      order.payment_status = 'SUCCEEDED';
      order.payment_amount = event.data.amount;
      order.paid_at = new Date().toISOString();
      dispatch.touch(order);
      sse.publish(order.id, trackEvent(order, 'payment'));
    }
    return res.json({ received: true });
  })
);

module.exports = router;
