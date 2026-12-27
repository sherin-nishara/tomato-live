# Architecture

One Node.js (Fastify) deployable with clear modules. PostgreSQL holds the truth, Redis holds fast-changing data.

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] --> API[HTTP API]
  PP[Payment provider] -->|signed webhook| API
  API --> PG[(PostgreSQL)]
  API -->|enqueue on READY| Q[BullMQ queue]
  Q --> W[Dispatch worker]
  W --> PG
  W -->|nearest riders| GEO[(Redis GEO)]
  API -->|location pings| GEO
  GEO -->|pub/sub| SSE[SSE gateway]
  SSE --> C
```

## Modules
- `routes.js`, `auth.js`: HTTP contract, validation, JWT roles
- `orders.js`: state machine, idempotent creation
- `dispatch.js`: queue worker, offers, accept, sweeper
- `route.js`: stop ordering and batching cost
- `locations.js`: GEO writes, nearest search, offline detection
- `tracking.js`: SSE stream and ETA
- `payments.js`: signature check, idempotent processing
- `support.js`: support answers and delay classification

## Order flow
1. Customer creates an order. `(customer_id, Idempotency-Key)` is unique.
2. The payment webhook marks it paid; only then can the restaurant accept.
3. READY enqueues a dispatch job. The HTTP request never dispatches.
4. The worker offers the order to the nearest online rider with free capacity, for 30 s.
5. Accept assigns the rider. Timeout moves the offer to the next rider.
6. The rider marks PICKED_UP, then DELIVERED, which frees capacity.

## Concurrency
- Locks are always taken in the same order: order row, then rider row.
- Partial unique indexes: one pending and one accepted offer per order.
- Pending offers reserve capacity; a CHECK constraint bounds `active_load`.
- Jobs are idempotent. A 1 s sweeper recovers lost jobs and expired offers.

## Realtime
Pings and status changes are published to Redis channels. Each SSE connection subscribes to its order and rider, so it works across several API instances.

## Trade-offs and limits
- ETA is distance based, with no traffic data.
- One GEO key lives on one Redis node; shard by city or zone to scale.
- Location history is not stored.
- Batching uses cheapest insertion on straight-line estimates; customer ETA does not yet include the other stop.
- Surge is computed per restaurant area at dispatch time; it changes radius and detour limit, not price.
- Order prices come from the client, as there is no menu service.

## Next
Menu and pricing service, routed ETA, metrics and tracing.

## Data model
```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o{ orders : "customer or restaurant"
  riders ||--o{ orders : delivers
  orders ||--o{ offers : has
  riders ||--o{ offers : receives
  orders ||--o{ payment_events : "paid by"
```

| Table | Key columns | Guarantees |
|---|---|---|
| users | id, role, email, password_hash, lat, lng | unique email |
| riders | id, capacity, active_load | load between 0 and capacity |
| orders | id, customer_id, restaurant_id, rider_id, status, payment_status, total, timestamps | unique (customer_id, idem_key) |
| offers | id, order_id, rider_id, status, expires_at | one pending and one accepted per order |
| payment_events | id (provider event id), order_id | each event processed once |

Redis: `riders:geo` (positions), `riders:seen` (last ping), pub/sub `order:{id}` and `rider:{id}`, BullMQ `dispatch`.
