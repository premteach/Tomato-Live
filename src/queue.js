'use strict';

// Async job queue with a single sequential worker. Dispatch decisions are
// never made inside an HTTP request: order READY only enqueues a job, and
// the worker processes jobs one at a time. Sequential processing plus
// synchronous check-and-set in acceptOffer is what guarantees zero double
// assignment under parallel load. In production this queue is BullMQ/Redis
// or SQS; the handler contract stays the same.
class AsyncQueue {
  constructor(handler) {
    this.handler = handler;
    this.jobs = [];
    this.running = false;
  }

  push(job) {
    this.jobs.push(job);
    this.pump();
  }

  pump() {
    if (this.running) return;
    const job = this.jobs.shift();
    if (job === undefined) return;
    this.running = true;
    setImmediate(async () => {
      try {
        await this.handler(job);
      } catch (err) {
        console.error('queue job failed:', err);
      }
      this.running = false;
      this.pump();
    });
  }

  get size() {
    return this.jobs.length;
  }
}

module.exports = { AsyncQueue };
