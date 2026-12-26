'use strict';

const express = require('express');
const store = require('../store');
const { authRequired } = require('../auth');
const { forbidden, notFound, wrap } = require('../errors');
const { requireObject, requireString } = require('../validate');
const { etaSecondsFor, riderDistanceKm } = require('../eta');

const router = express.Router();

// --- Tools ---------------------------------------------------------------
// The support agent may only speak from tool results over real order data.
// It never invents a status: unknown orders 404, unassigned riders are
// reported as unassigned, ETAs come from the same ETA engine as tracking.
const tools = {
  get_order(orderId) {
    return store.orders.get(orderId) || null;
  },
  get_rider(order) {
    return order.rider_id ? store.actors.get(order.rider_id) : null;
  },
  get_eta_seconds(order) {
    return etaSecondsFor(order);
  },
  get_rider_distance_km(order) {
    return riderDistanceKm(order);
  },
  classify_delay(order) {
    return classifyDelay(order);
  },
};

// Delay-reason classification for ops.
function classifyDelay(order) {
  const now = Date.now();
  const ageMin = (iso) => (iso ? Math.round((now - new Date(iso).getTime()) / 60000) : null);
  switch (order.status) {
    case 'CANCELLED':
      return { code: 'CANCELLED', reason: 'The order was cancelled.' };
    case 'DELIVERED':
      return { code: 'DELIVERED', reason: 'The order has been delivered.' };
    case 'PLACED':
      if (order.payment_status !== 'SUCCEEDED') {
        return { code: 'PAYMENT_PENDING', reason: 'Payment has not succeeded yet, so the restaurant cannot accept the order.' };
      }
      return { code: 'AWAITING_RESTAURANT_ACCEPTANCE', reason: 'Payment is done; the restaurant has not accepted the order yet.' };
    case 'ACCEPTED': {
      const mins = ageMin(order.accepted_at);
      if (mins != null && mins > 20) {
        return { code: 'RESTAURANT_PREPARATION_DELAY', reason: `The restaurant accepted ${mins} minutes ago and the food is still being prepared.` };
      }
      return { code: 'RESTAURANT_PREPARING', reason: 'The restaurant is preparing the food.' };
    }
    case 'READY': {
      if (!order.rider_id) {
        const mins = ageMin(order.ready_at);
        if (mins != null && mins > 5) {
          return { code: 'NO_RIDER_AVAILABLE', reason: `Food has been ready for ${mins} minutes and no rider has accepted yet; dispatch keeps offering it to nearby riders.` };
        }
        return { code: 'ASSIGNING_RIDER', reason: 'Food is ready and a rider is being assigned.' };
      }
      return { code: 'RIDER_TO_RESTAURANT', reason: 'A rider is assigned and heading to the restaurant for pickup.' };
    }
    case 'PICKED_UP': {
      const eta = etaSecondsFor(order);
      if (eta != null && eta > 1800) {
        return { code: 'LONG_ROUTE_OR_TRAFFIC', reason: 'The rider has picked up the order; the remaining route is long or traffic is slow.' };
      }
      return { code: 'RIDER_TO_CUSTOMER', reason: 'The rider has picked up the order and is on the way.' };
    }
    default:
      return { code: 'UNKNOWN', reason: 'Status is being checked.' };
  }
}

function statusSentence(order, etaSeconds, distanceKm) {
  const etaText = etaSeconds == null ? null : `about ${Math.max(1, Math.ceil(etaSeconds / 60))} minutes away`;
  const distText = distanceKm == null ? null : `${distanceKm} km away`;
  switch (order.status) {
    case 'PLACED':
      return order.payment_status === 'SUCCEEDED'
        ? 'Your order is placed and paid. The restaurant has not accepted it yet.'
        : 'Your order is placed but payment has not succeeded yet, so the restaurant cannot accept it.';
    case 'ACCEPTED':
      return 'The restaurant accepted your order and is preparing the food.';
    case 'READY':
      if (!order.rider_id) return 'Your food is ready. A rider is being assigned right now.';
      return `Your food is ready and your rider is heading to the restaurant${distText ? ` (${distText})` : ''}${etaText ? `, ${etaText} from pickup` : ''}.`;
    case 'PICKED_UP':
      return `Your rider has picked up your order and is on the way${distText ? ` (${distText})` : ''}${etaText ? `, ${etaText}` : ''}.`;
    case 'DELIVERED':
      return 'Your order has been delivered.';
    case 'CANCELLED':
      return 'Your order was cancelled.';
    default:
      return `Your order status is ${order.status}.`;
  }
}

// POST /api/support/ask {order_id, question}
router.post(
  '/ask',
  authRequired,
  wrap(async (req, res) => {
    const body = requireObject(req.body);
    const orderId = body.order_id || body.orderId;
    if (!orderId || typeof orderId !== 'string') {
      const { badRequest } = require('../errors');
      throw badRequest('Field "order_id" is required');
    }
    const question = requireString(body, 'question');

    const toolsUsed = ['get_order'];
    const order = tools.get_order(orderId);
    if (!order) throw notFound('Order not found');
    if (req.actor.role === 'customer' && order.customer_id !== req.actor.id) {
      throw forbidden('You can only ask about your own orders');
    }
    if (!['customer', 'admin'].includes(req.actor.role)) {
      throw forbidden('Support is available to customers and admins');
    }

    toolsUsed.push('get_rider', 'get_eta_seconds', 'get_rider_distance_km', 'classify_delay');
    const eta = tools.get_eta_seconds(order);
    const distance = tools.get_rider_distance_km(order);
    const delay = tools.classify_delay(order);

    const q = question.toLowerCase();
    let answer;
    if (/late|delay|why|slow|taking/.test(q)) {
      answer = `${delay.reason} ${statusSentence(order, eta, distance)}`;
    } else {
      answer = statusSentence(order, eta, distance);
    }

    res.json({
      answer,
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      eta_seconds: eta,
      eta_minutes: eta == null ? null : Math.ceil(eta / 60),
      delay_reason: delay.code,
      tools_used: toolsUsed,
    });
  })
);

module.exports = router;
module.exports.classifyDelay = classifyDelay;
