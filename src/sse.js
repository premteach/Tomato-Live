'use strict';

// Realtime gateway: Server-Sent Events, one channel per order.
// Subscribers are the customer (and restaurant/rider/admin) watching an
// order; every status change, assignment and rider ping publishes an event.
class SseHub {
  constructor() {
    this.channels = new Map(); // orderId -> Set<res>
  }

  subscribe(orderId, res) {
    if (!this.channels.has(orderId)) this.channels.set(orderId, new Set());
    this.channels.get(orderId).add(res);
    res.on('close', () => this.unsubscribe(orderId, res));
  }

  unsubscribe(orderId, res) {
    const set = this.channels.get(orderId);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) this.channels.delete(orderId);
  }

  publish(orderId, event) {
    const set = this.channels.get(orderId);
    if (!set) return;
    const frame = `event: ${event.type || 'update'}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch {
        this.unsubscribe(orderId, res);
      }
    }
  }

  clear() {
    this.channels.clear();
  }
}

const sse = new SseHub();

module.exports = { SseHub, sse };
