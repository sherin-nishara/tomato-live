# Tomato Live: order dispatch and live tracking backend

Node.js (Fastify), PostgreSQL, Redis (GEO, pub/sub, BullMQ). One deployable, clear modules. API docs at `/docs`.

```
HTTP API ──► PostgreSQL (orders, offers, payments)
   │  └────► BullMQ queue ──► dispatch worker ──► offers
   ├──► Redis GEO (rider pings) ──► pub/sub ──► SSE gateway
```

| Module | Responsibility |
|---|---|
| `src/routes.js` | HTTP contract, validation, roles |
| `src/orders.js` | State machine, idempotent creation |
| `src/dispatch.js` | Queue worker, offers, accept, sweeper |
| `src/locations.js` | Redis GEO, offline detection |
| `src/tracking.js` | SSE and ETA |
| `src/payments.js` | Signed webhook |
| `src/support.js` | Support agent and delay classification |

## Run
```bash
docker compose up --build          # http://localhost:3000/docs
npm install && npm test            # needs local Postgres and Redis (docker compose up postgres redis)
ORDERS=300 RIDERS=100 SECONDS=120 npm run simulate
```

## Deploy (Render)
New > Blueprint > select this repo (`render.yaml`). Set `ADMIN_EMAIL` and `ADMIN_PASSWORD`; `ANTHROPIC_API_KEY` is optional. Free instances sleep when idle, so open `/health` before testing.

| Variable | Default |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | local |
| `JWT_SECRET` | required in production |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` |
| `ENABLE_EVAL` | off. Enables `/api/eval/actors`, which is unauthenticated |
| `OFFER_TTL_MS` / `RIDER_STALE_MS` / `DISPATCH_RADIUS_KM` | 30000 / 60000 / 5 |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | unset: support answers come from rules |

## API notes
- Errors: `{"error":{"code","message","details"}}`
- Create order: `{"restaurant_id", "items":[{"name","qty","price"}], "dropoff":{"lat","lng"}}`. `total` may be sent instead of priced items. `dropoff` defaults to the customer's location. There is no menu service, so prices are client-supplied.
- A repeated `Idempotency-Key` returns the original order (200). Same key with a different body: 409.
- Status: `{"status":"ACCEPTED"}`.

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED (paid only) | restaurant |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP (rider assigned) | that rider |
| PICKED_UP | DELIVERED | that rider |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant, admin |
| READY | CANCELLED | restaurant, admin |

A cancelled paid order is marked `REFUND_DUE`.

### Tracking
`GET /api/orders/:id/track` (SSE). Send the bearer header, or `?token=` for browser `EventSource`. Events: `snapshot`, `status`, `location`, `eta`. The stream closes on DELIVERED or CANCELLED.

ETA uses straight-line distance x 1.3 at 20 km/h plus a 15 minute preparation estimate. It has no traffic data.

### Webhooks
Forged or older than 5 minutes: 401. A replay of a processed event id: 200 `{"duplicate":true}` with no effect, so a retrying provider stops.

### Support
`POST /api/support/ask {"question","order_id?"}`. Facts come from a tool reading the database; ownership is checked outside the model. A model reply claiming a status the order is not in is discarded for a rules-based one. Ops view: `GET /api/admin/delays` (admin).

## Design answers

**How is double assignment prevented?** Several layers, with PostgreSQL as the source of truth.
1. Dispatch and accept lock the order row first, then the rider row (`FOR UPDATE`), so parallel workers serialize without deadlocking.
2. Partial unique indexes allow one PENDING and one ACCEPTED offer per order.
3. Pending offers reserve rider capacity, and accept increments `active_load` only if `active_load < capacity`, backed by a CHECK constraint.

Queue jobs are therefore safe to run twice.

**What if a rider accepts after the timeout?** Accept compares `expires_at` with the database clock inside the lock. A late accept gets 409 `OFFER_EXPIRED`, even if the expiry job has not run. The order goes to the next rider; the same rider is not re-offered it for 90 s. A 1 s sweeper recovers lost jobs.

**How do location writes scale?** A ping is one Redis round trip (`GEOADD`, `ZADD`, `PUBLISH`) and never touches PostgreSQL. 100 riders at 5 s is 20 writes/s; 10,000 riders is 2,000/s. Next steps: stateless API replicas behind a load balancer, then GEO keys sharded by city or zone, since one key lives on one Redis node. Location history is not stored.

## Bonus
- **Batching:** a rider already collecting from the same restaurant, with a drop within 1.5 km, is preferred (capacity permitting). It does not compute an optimised route.
- **Rate limiting:** Redis-backed, per token: 600/min, 20/min on auth and support.

## Measured locally
300 orders, 100 riders, 2 minutes: 300 delivered, 0 double assignments, 0 capacity breaches, 0 errors. READY to assigned: median 0.4 s, p99 1.0 s (simulated riders poll every second). Hosted free tiers will be slower.

Support can also use Google Gemini tool calling: set `GEMINI_API_KEY` (optional `GEMINI_MODEL`, default `gemini-3.5-flash-lite`). It takes priority over Anthropic.

## Local setup without Docker
`cp .env.example .env`, edit it, then `node --env-file=.env src/server.js`.

## Test logins
Use with `POST /api/auth/login` on the live link. Password for all: `demo-pass-123`.

| Role | Email |
|---|---|
| customer | customer@example.com |
| restaurant | restaurant@example.com |
| rider | rider@example.com |

The admin account is set through environment variables and is not published here.

## Feature status
| Item | Status |
|---|---|
| M1 Auth, roles, validation, errors | Done |
| M2 State machine, idempotent creation | Done |
| M3 Redis GEO, 60 s offline | Done |
| M4 Queue-driven dispatch, 30 s offers | Done |
| M5 SSE tracking and ETA | Done (distance-based ETA, no traffic) |
| M6 Signed, idempotent webhook | Done |
| M7 Support and delay classification | Done (Gemini tool calling, rules fallback) |
| G1 Race tests | Done |
| G2 Simulator | Done |
| Bonus: rate limiting | Done |
| Bonus: batching | Partial: prefers same restaurant and nearby drop, no route optimisation |
| Bonus: surge-aware assignment | Not done |

Live simulator run: 300 orders, 100 riders, 300 delivered, 0 double assignments.

## AI usage log
| Task | Tool | My part |
|---|---|---|
| Design, application code, tests, simulator, docs | Claude | Gave the brief |
| Deployment on Render | Claude for guidance | Deployed and configured it |
| Live testing | Scripts written by Claude | Ran them and reported results |
| Fix for `?token=` tracking | Claude | Applied and pushed |
| Gemini support | Claude | Applied, pushed and verified live |
| Support answers at runtime | Google Gemini API | Added the API key |
