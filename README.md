# Tomato — Food Delivery Backend

Backend for a food-delivery platform doing 50,000 orders/day in one city:
order API, async dispatch worker, rider location ingestion, and a realtime
tracking gateway. One deployable (Node.js + Express) with clear modules.
The API is the product; OpenAPI docs live at `/docs`.

## Architecture

```
                ┌────────────────────────────────────────────────┐
  Customer ───► │  Order API (Express)                            │
  Restaurant ─► │   auth (JWT roles) · validation · state machine │
  Rider ──────► │   idempotent order creation                     │
                │                                                 │
                │  Dispatch queue ──► sequential worker           │
                │   READY order -> nearest available rider offer  │
                │   30s to accept, else next rider                │
                │                                                 │
                │  Location store: lat/lng grid index             │
                │   O(1) ping writes, bucketed nearest queries    │
                │   silent 60s -> offline                         │
                │                                                 │
                │  Realtime gateway (SSE per order)               │
                │   snapshot + status / assignment / location     │
                │   events with live ETA                          │
                │                                                 │
  Payment ────► │  Signed webhook (HMAC, idempotent)              │
  Support ────► │  Grounded answers via tool calls over real data │
                └────────────────────────────────────────────────┘
```

Modules (`src/`): `app.js` (wiring, CORS, rate limiting), `routes/`
(auth, orders, riders, payments, support, eval), `dispatch.js` (queue
worker, offers, atomic accept), `geo.js` (grid index + haversine),
`eta.js`, `sse.js` (realtime hub), `queue.js`, `store.js`, `auth.js`,
`validate.js`, `errors.js`, `openapi.js`.

## Run it

```bash
npm install
EVAL_MODE=true npm start        # http://localhost:3000, docs at /docs
npm test                        # 13 integration tests incl. dispatch races
npm run simulate                # 200 orders, 100 moving riders (server must be running)
ORDERS=300 RIDERS=100 npm run simulate
```

Verified locally: 300 orders / 100 riders — all assigned and delivered in
~9s, **zero double assignments, zero capacity violations**.

## API contract

| Endpoint | Who | Notes |
|---|---|---|
| `POST /api/auth/register` / `POST /api/auth/login` | anyone | Roles: customer, restaurant, rider, admin (JWT) |
| `POST /api/orders` | customer | `Idempotency-Key` header; replay returns the same order |
| `GET /api/orders/:id` | owner / restaurant / assigned rider / admin | Includes `id`, `status`, `total`, ETA |
| `POST /api/orders/:id/status` | per transition | `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, `CANCELLED` from PLACED/ACCEPTED/READY; illegal transitions get `409 INVALID_TRANSITION` |
| `GET /api/orders/:id/track` | customer etc. | SSE: `snapshot`, then `status` / `assigned` / `location` / `payment` events with `eta_seconds`. Token via `Authorization` header or `?token=` (EventSource) |
| `POST /api/riders/:id/location` | rider | `{lat, lng}` ping; heartbeat for offline detection |
| `GET /api/riders/:id/offers` | rider | `{offers: [{offer_id, order_id}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | rider | Atomic; `409` if expired/taken/at capacity |
| `POST /api/riders/:id/offers/:offerId/reject` | rider | Order moves to next rider immediately |
| `POST /api/payments/webhook` | provider | Signed, idempotent; order can only be ACCEPTED after `payment.succeeded` |
| `POST /api/support/ask` | customer | `{order_id, question}` grounded answer + `delay_reason` |
| `POST /api/eval/actors` | test hook | Only with `EVAL_MODE=true` |
| `GET /api/admin/stats` | admin | Orders by status, riders online, surge factor |
| `GET /docs`, `GET /openapi.json`, `GET /health` | anyone | |

Every error uses one format: `{ "error": { "code": "...", "message": "..." } }`
with 400 validation, 401 unauthenticated, 403 forbidden, 404 not found,
409 conflict, 429 rate limited.

### Payment webhook

`POST /api/payments/webhook`, body
`{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`,
header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
The signature is verified in constant time over the raw body, timestamps
outside a 5-minute window are rejected, and event ids are deduplicated —
forged webhooks get 400, replays get `{received: true, duplicate: true}`
and change nothing. Set `WEBHOOK_SECRET=whsec_aiopen_r2_test` on the
deployment for the eval (that is also the built-in default).

### Eval test hooks

With `EVAL_MODE=true`, `POST /api/eval/actors`
`{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}`
returns `{riders: [{id, token, capacity}], restaurants: [{id, token}], customers: [{id, token}]}`.
Actors are placed within ~1 km of `near`; riders start online.

## Design decisions (walkthrough)

**How do you prevent double assignment?**
Three layers. (1) Dispatch never runs inside an HTTP request: a READY order
enqueues a job and a single sequential worker makes matching decisions one
at a time. (2) An order has at most one PENDING offer, and pending offers
reserve rider capacity, so offers spread across riders instead of piling
onto the nearest one. (3) Accept is a synchronous check-and-set — offer
pending, not expired, order unassigned, rider under capacity, then commit —
with no `await` in between, so parallel accepts cannot interleave. Ten
parallel accepts of one offer produce exactly one 200 and nine 409s (tested).
In a multi-instance deployment the same check-and-set becomes a conditional
UPDATE / Redis Lua script; the module boundary is where that swap happens.

**What happens when a rider accepts after the timeout?**
The offer expires at 30s (`OFFER_TIMEOUT_MS`), the order is immediately
offered to the next nearest available rider, and the late accept fails with
`409 OFFER_EXPIRED`. The rider is never assigned an order someone else is
already carrying, and the order never waits on a dead offer. Rejecting an
offer re-dispatches instantly instead of waiting for the timeout.

**How do location writes scale?**
Pings are O(1): one grid-bucket upsert in the location index (the same idea
as Redis GEO / PostGIS). Nearest-rider queries scan only the buckets inside
the search radius and refine with exact haversine distances. A ping is also
the rider's heartbeat — silent for 60s (`OFFLINE_AFTER_MS`) and the sweeper
marks them offline and dispatch stops offering them orders; the next ping
brings them back and immediately retries waiting orders. At 50k orders/day
the same design shards by city/zone with Redis GEO per shard; the API and
dispatch logic do not change.

**Dispatch details.** Radius starts at 5 km and expands to 25 km; if nobody
is available the order retries with backoff and is re-tried the instant a
rider frees capacity or comes online. Riders who already timed out on an
order are not re-offered it until everyone nearby has been tried.

**ETA.** Haversine distance from rider to target (restaurant before pickup,
customer after) at an average urban speed (`AVG_SPEED_KMH`, default 25),
recomputed on every ping and pushed over SSE.

**AI support.** `POST /api/support/ask` answers only from tool calls over
real data (`get_order`, `get_rider`, `get_eta_seconds`,
`get_rider_distance_km`, `classify_delay`) and returns `tools_used` so the
grounding is auditable. Unknown orders 404 — a status is never invented.
Delay reasons are classified for ops: `PAYMENT_PENDING`,
`AWAITING_RESTAURANT_ACCEPTANCE`, `RESTAURANT_PREPARATION_DELAY`,
`NO_RIDER_AVAILABLE`, `RIDER_TO_RESTAURANT`, `LONG_ROUTE_OR_TRAFFIC`, etc.

**Bonus features.**
- *Batching:* a rider already carrying an order from the same restaurant
  gets a distance discount in candidate scoring, so a second order on the
  same route preferentially goes to them (capacity permitting).
- *Surge-aware assignment:* when ready orders outnumber available riders
  (surge factor > 1.5, visible in `/api/admin/stats`), dispatch searches
  the full radius immediately instead of expanding gradually.
- *Rate limiting:* per-token fixed-window limiter (429 + `Retry-After`),
  sized so 100 riders pinging every 5s and 300 orders in 2 minutes pass
  comfortably.

## Environment

See `.env.example`: `PORT`, `JWT_SECRET`, `WEBHOOK_SECRET`, `EVAL_MODE`,
`OFFER_TIMEOUT_MS`, `OFFLINE_AFTER_MS`, `DISPATCH_RADIUS_KM`,
`MAX_DISPATCH_RADIUS_KM`, `AVG_SPEED_KMH`, `RATE_LIMIT_PER_MIN`.

## Deploy

Any Node host works (Render / Railway / Fly.io / a VM):

- Build: `npm install` · Start: `npm start` · Health check: `/health`
- Env: `EVAL_MODE=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`,
  `JWT_SECRET=<long random string>`

State is in-memory in this single deployable, so run exactly one instance.
The store/queue/geo modules are the seams for Postgres + Redis (BullMQ)
when scaling past one instance.

## Tests

`npm test` — 13 integration tests: eval actors, auth/roles, idempotent
creation, state machine + payment gate, forged/replayed webhooks, dispatch
happy path, parallel-accept race, parallel-dispatch race (20 orders,
5 riders × capacity 2), offer timeout + late accept, capacity, offline
detection, SSE snapshot + live events, grounded support, rate limiting.
