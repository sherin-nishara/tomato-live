import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { signPayload } from '../src/payments.js';

const cfg = loadConfig({ enableEval: true, enableRateLimit: false, offerTtlMs: 1500, queueName: `test-${Date.now()}`, adminEmail: undefined });
let app, base;
// A different area per test keeps riders from earlier tests out of range.
let area = 10 + Math.random() * 40;

before(async () => {
  app = await buildApp(cfg);
  await app.listen({ port: 0 });
  base = `http://127.0.0.1:${app.server.address().port}`;
  // Earlier runs may have left orders waiting; they would disturb timing.
  await app.deps.db.q(`UPDATE orders SET status='CANCELLED' WHERE status NOT IN ('DELIVERED','CANCELLED')`);
});
after(() => app.close());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, url, token, payload, headers = {}) {
  const res = await app.inject({
    method, url, payload,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(typeof payload === 'string' ? { 'content-type': 'application/json' } : {}), ...headers },
  });
  return { status: res.statusCode, body: res.json() };
}
async function world(riders = 2, capacity = 2) {
  area += 0.5;
  const near = { lat: area, lng: 80 };
  const { body } = await call('POST', '/api/eval/actors', null, { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity });
  await Promise.all(body.riders.map((r) => call('POST', `/api/riders/${r.id}/location`, r.token, near)));
  return { ...body, near, customer: body.customers[0], restaurant: body.restaurants[0] };
}
const create = (w, key = randomUUID(), total = 100) =>
  call('POST', '/api/orders', w.customer.token, { restaurant_id: w.restaurant.id, total }, { 'idempotency-key': key });
const setStatus = (id, token, status) => call('POST', `/api/orders/${id}/status`, token, { status });
function pay(order, { id = `evt_${randomUUID()}`, secret = cfg.webhookSecret, t } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  return call('POST', '/api/payments/webhook', null, raw, { 'x-signature': signPayload(secret, raw, t) });
}
async function ready(w) {
  const { body: o } = await create(w);
  await pay(o);
  await setStatus(o.id, w.restaurant.token, 'ACCEPTED');
  await setStatus(o.id, w.restaurant.token, 'READY');
  return o;
}
const offers = async (r) => (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers;
const accept = (r, offer) => call('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token);
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(50); }
  throw new Error('timed out');
}
const firstOffer = (w, not) => waitFor(async () => {
  for (const r of w.riders) {
    if (r.id === not) continue;
    const [offer] = await offers(r);
    if (offer) return { rider: r, offer };
  }
});

test('idempotent creation, including concurrent retries', async () => {
  const w = await world(0);
  const key = randomUUID();
  const res = await Promise.all(Array.from({ length: 10 }, () => create(w, key)));
  assert.equal(new Set(res.map((r) => r.body.id)).size, 1);
  assert.equal(res.filter((r) => r.status === 201).length, 1);
  assert.equal((await create(w, key, 999)).status, 409);
});

test('webhook: forged, stale and replayed events', async () => {
  const w = await world(0);
  const { body: o } = await create(w);
  assert.equal((await setStatus(o.id, w.restaurant.token, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await pay(o, { secret: 'wrong' })).status, 401);
  assert.equal((await pay(o, { t: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
  assert.equal((await pay(o, { id: `e_${o.id}` })).body.duplicate, false);
  assert.equal((await pay(o, { id: `e_${o.id}` })).body.duplicate, true);
  assert.equal((await setStatus(o.id, w.restaurant.token, 'ACCEPTED')).status, 200);
});

test('illegal transitions and wrong roles are rejected', async () => {
  const w = await world(0);
  const { body: o } = await create(w);
  assert.equal((await setStatus(o.id, w.restaurant.token, 'READY')).status, 409);
  assert.equal((await setStatus(o.id, w.restaurant.token, 'DELIVERED')).status, 409);
  assert.equal((await setStatus(o.id, w.customer.token, 'ACCEPTED')).status, 403);
  assert.equal((await setStatus(o.id, w.customer.token, 'CANCELLED')).status, 200);
  assert.equal((await setStatus(o.id, w.customer.token, 'CANCELLED')).status, 409);
});

test('parallel dispatch gives one offer; parallel accepts assign once', async () => {
  const w = await world(5);
  const o = await ready(w);
  await Promise.all(Array.from({ length: 25 }, () => app.deps.dispatch.dispatch(o.id)));
  const { rider, offer } = await firstOffer(w);
  const all = (await Promise.all(w.riders.map(offers))).flat();
  assert.equal(all.length, 1);
  const res = await Promise.all(Array.from({ length: 10 }, () => accept(rider, offer)));
  assert.ok(res.every((r) => r.status === 200));
  const [{ active_load: n }] = await app.deps.db.q('SELECT active_load FROM riders WHERE id=$1', [rider.id]);
  assert.equal(n, 1);
});

test('capacity holds under parallel dispatch', async () => {
  const w = await world(1, 2);
  const list = [];
  for (let i = 0; i < 6; i++) list.push(await ready(w));
  await Promise.all(list.flatMap((o) => [app.deps.dispatch.dispatch(o.id), app.deps.dispatch.dispatch(o.id)]));
  const [rider] = w.riders;
  const open = await waitFor(async () => { const x = await offers(rider); return x.length === 2 && x; });
  await Promise.all(open.map((f) => accept(rider, f)));
  await sleep(1500);
  assert.equal((await offers(rider)).length, 0);
  const [{ n }] = await app.deps.db.q('SELECT count(*)::int AS n FROM orders WHERE rider_id=$1', [rider.id]);
  assert.equal(n, 2);
});

test('late accept is rejected and the offer moves on', async () => {
  const w = await world(2);
  await ready(w);
  const first = await firstOffer(w);
  await sleep(cfg.offerTtlMs + 200);
  const late = await accept(first.rider, first.offer);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  const second = await firstOffer(w, first.rider.id);
  assert.equal((await accept(second.rider, second.offer)).status, 200);
});

test('tracking stream and grounded support answer', async () => {
  const w = await world(1);
  const o = await ready(w);
  const { rider, offer } = await firstOffer(w);
  const ctl = new AbortController();
  const res = await fetch(`${base}/api/orders/${o.id}/track`, { headers: { authorization: `Bearer ${w.customer.token}` }, signal: ctl.signal });
  let seen = '';
  const reading = (async () => { for await (const c of res.body) seen += Buffer.from(c).toString(); })().catch(() => {});
  await waitFor(() => seen.includes('event: snapshot'));
  await accept(rider, offer);
  await waitFor(() => seen.includes(rider.id));
  await call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: w.near.lat + 0.001, lng: 80 });
  await waitFor(() => seen.includes('event: location') && seen.includes('eta_seconds'));
  ctl.abort();
  await reading;
  const a = await call('POST', '/api/support/ask', w.customer.token, { order_id: o.id, question: 'Why is it late?' });
  assert.equal(a.body.status, 'READY');
  assert.match(a.body.answer, /ready at the restaurant/);
});

test('riders silent past the limit go offline', async () => {
  const w = await world(1);
  const { locations, redis } = app.deps;
  assert.equal((await locations.nearest(w.near)).length, 1);
  await redis.zadd('riders:seen', Date.now() - cfg.riderStaleMs - 1000, w.riders[0].id);
  assert.equal((await locations.nearest(w.near)).length, 0);
  await locations.sweepOffline();
  assert.equal(await locations.position(w.riders[0].id), null);
});

test('batching: a second nearby order joins the same rider on one route', async () => {
  const w = await world(3, 2);
  await ready(w);
  const first = await firstOffer(w);
  await accept(first.rider, first.offer);
  // Move another rider closer to the restaurant than the carrying one.
  await call('POST', `/api/riders/${first.rider.id}/location`, first.rider.token, { lat: w.near.lat + 0.004, lng: 80 });
  await ready(w);
  const second = await firstOffer(w);
  assert.equal(second.rider.id, first.rider.id);
  await accept(second.rider, second.offer);
  const { body } = await call('GET', `/api/riders/${first.rider.id}/route`, first.rider.token);
  assert.equal(body.stops.length, 4);
  for (const id of new Set(body.stops.map((s) => s.order_id))) {
    assert.deepEqual(body.stops.filter((s) => s.order_id === id).map((s) => s.type), ['pickup', 'drop']);
  }
});

test('surge: detected under load and widens the search radius', async () => {
  const w = await world(1);
  const [rider] = w.riders;
  // About 6 km away: outside the normal 5 km radius, inside the surge radius.
  await call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: w.near.lat + 0.054, lng: 80 });
  for (let i = 0; i < 4; i++) await ready(w);
  const { body } = await call('GET', `/api/surge?lat=${w.near.lat}&lng=80`, rider.token);
  assert.equal(body.active, true);
  assert.equal(body.radius_km, 7.5);
  await waitFor(async () => (await offers(rider)).length > 0);
});
