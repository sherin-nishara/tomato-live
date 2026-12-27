# Tomato Live

Order dispatch and live tracking backend for food delivery. When an order is ready, it is offered to the nearest free rider, and the customer follows the delivery in real time with an ETA.

- **Live:** https://tomato-live-v2w5.onrender.com
- **API docs:** https://tomato-live-v2w5.onrender.com/docs
- **Design:** [ARCHITECTURE.md](ARCHITECTURE.md)

**Stack:** Node.js, Fastify, PostgreSQL, Redis (GEO, pub/sub), BullMQ, Server-Sent Events.

## Quick start

With Docker:

```bash
docker compose up --build      # http://localhost:3000/docs
```

Without Docker (Node 20.6+, PostgreSQL and Redis running):

```bash
npm install
cp .env.example .env           # then edit
node --env-file=.env src/server.js
```

## Configuration

| Variable | Purpose | Default |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | Data stores | local |
| `JWT_SECRET` | Token signing, required in production | dev value |
| `WEBHOOK_SECRET` | Payment signature secret | `whsec_aiopen_r2_test` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Admin account created at startup | unset |
| `ENABLE_EVAL` | Enables the unauthenticated test hook `/api/eval/actors` | off |
| `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` | Model for support answers | unset (rule-based) |
| `OFFER_TTL_MS` | Time a rider has to accept | 30000 |
| `RIDER_STALE_MS` | Silence before a rider is offline | 60000 |
| `DISPATCH_RADIUS_KM` | Search radius | 5 |
| `RATE_LIMIT` | Set `false` to disable | on |

## Test logins

Use with `POST /api/auth/login`. Password for all: `demo-pass-123`.

| Role | Email |
|---|---|
| Customer | customer@example.com |
| Restaurant | restaurant@example.com |
| Rider | rider@example.com |

The admin account is configured through environment variables and is not published.

## API

Authenticate with `Authorization: Bearer <token>`.

| Endpoint | Role | Purpose |
|---|---|---|
| `POST /api/auth/register`, `/login` | public | Accounts and tokens |
| `POST /api/orders` | customer | Create order, needs `Idempotency-Key` |
| `GET /api/orders/:id` | participant | Order, rider location, ETA |
| `POST /api/orders/:id/status` | by transition | Change status |
| `GET /api/orders/:id/track` | participant | Live event stream |
| `POST /api/riders/:id/location` | rider | Location ping, every 5 s |
| `GET /api/riders/:id/offers` | rider | Open offers |
| `POST /api/riders/:id/offers/:offerId/accept` | rider | Accept an offer |
| `POST /api/payments/webhook` | signed | Payment confirmation |
| `POST /api/support/ask` | customer, admin | Order questions |
| `GET /api/admin/delays` | admin | Delayed orders by cause |
| `GET /api/riders/:id/route` | rider | Stop order for carried orders |
| `GET /api/surge?lat=&lng=` | any role | Demand against free riders |

### Orders

```json
{ "restaurant_id": "…", "items": [{ "name": "Meals", "qty": 1, "price": 150 }], "dropoff": { "lat": 13.08, "lng": 80.27 } }
```

`total` may replace priced items. Repeating a key returns the original order; reusing it with a different body returns 409.

| From | To | Allowed |
|---|---|---|
| PLACED | ACCEPTED (after payment) | restaurant |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP | assigned rider |
| PICKED_UP | DELIVERED | assigned rider |
| PLACED, ACCEPTED | CANCELLED | customer, restaurant, admin |
| READY | CANCELLED | restaurant, admin |

### Live tracking

Server-Sent Events: `snapshot`, `status`, `location`, `eta`. Browsers using `EventSource` can pass `?token=`. The stream closes when the order is delivered or cancelled.

### Payments

`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Forged or older than 5 minutes: 401. A repeated event id returns 200 with `duplicate: true` and changes nothing.

### Support

The model reads order data through a tool call. Ownership is checked outside the model, and replies claiming a wrong status are replaced by a rule-based answer.

### Errors

```json
{ "error": { "code": "INVALID_TRANSITION", "message": "Cannot move from PLACED to READY" } }
```

## Reliability and scaling

- **One rider per order:** row locks (order, then rider) and unique indexes on pending and accepted offers.
- **Rider capacity:** pending offers reserve space, and a database constraint caps the load.
- **Late accepts:** expiry is checked against the database clock and returns `OFFER_EXPIRED`.
- **Recovery:** jobs are safe to repeat, and a sweeper retries waiting orders.
- **Location writes:** one Redis round trip per ping, none to PostgreSQL.
- **Rate limits:** per token, 600/min; 20/min on authentication and support.
- **Order batching:** an order joins a rider's route when the extra ride and the delay to carried orders are each 5 minutes or less.
- **Surge:** with at least 3 orders waiting and more orders than free riders, the radius grows 1.5x and the detour limit doubles.

## Testing

```bash
npm test                                                   # integration tests, needs PostgreSQL and Redis
ORDERS=300 RIDERS=100 SECONDS=120 npm run simulate         # load test, needs ENABLE_EVAL=true
BASE_URL=https://tomato-live-v2w5.onrender.com npm run simulate
```

Live run: 300 orders and 100 riders, 300 delivered, 0 double assignments, 0 capacity breaches.

## Feature status

| Feature | Status |
|---|---|
| Authentication, roles, validation | Complete |
| Order state machine, idempotency | Complete |
| Rider locations, offline detection | Complete |
| Queue-based dispatch | Complete |
| Live tracking | Complete |
| Payment webhook | Complete |
| Support and delay classification | Complete |
| Rate limiting | Complete |
| Order batching | Complete: cheapest-insertion routing for carried orders |
| Surge-aware assignment | Complete |

## Known limitations

- ETA is based on distance and has no traffic data.
- Item prices come from the client, as there is no menu service.
- Location history is not stored.

## AI usage log

| Task | Tool | My part |
|---|---|---|
| Design, application code, tests, simulator, documentation | Claude | Provided the brief |
| Deployment on Render | Claude for guidance | Deployed and configured |
| Live testing | Scripts written by Claude | Ran them and reported results |
| Fix for `?token=` tracking | Claude | Applied and pushed |
| Gemini support integration | Claude | Applied, pushed and verified live |
| Support answers at runtime | Google Gemini API | Added the API key |
