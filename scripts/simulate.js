// G2: 200 orders, 100 moving riders (override with ORDERS, RIDERS, SECONDS). Needs ENABLE_EVAL=true.
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const ORDERS = Number(process.env.ORDERS || 200);
const RIDERS = Number(process.env.RIDERS || 100);
const SECONDS = Number(process.env.SECONDS || 60);
const near = { lat: 13.0827, lng: 80.2707 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let errors = 0;

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok && res.status !== 409) { errors++; console.error(method, path, res.status, json.error?.code); }
  return { ok: res.ok, json };
}

const { json: actors } = await call('POST', '/api/eval/actors', null,
  { riders: RIDERS, restaurants: 10, customers: ORDERS, near, rider_capacity: 2 });
const riders = actors.riders.map((r) => ({ ...r, pos: { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 } }));
const owner = new Map(); // order id -> riders who successfully accepted it
const load = new Map();
const orders = new Map();
let delivered = 0, overCapacity = 0, done = false;

async function ride(r) {
  let lastPing = 0;
  const carrying = [];
  while (!done) {
    if (Date.now() - lastPing >= 5000) {
      r.pos.lat += (Math.random() - 0.5) * 0.001;
      r.pos.lng += (Math.random() - 0.5) * 0.001;
      await call('POST', `/api/riders/${r.id}/location`, r.token, r.pos);
      lastPing = Date.now();
    }
    const { json } = await call('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const offer of json.offers || []) {
      const res = await call('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token);
      if (!res.ok) continue;
      owner.set(offer.order_id, [...(owner.get(offer.order_id) || []), r.id]);
      load.set(r.id, (load.get(r.id) || 0) + 1);
      if (load.get(r.id) > r.capacity) overCapacity++;
      carrying.push({ id: offer.order_id, at: Date.now() });
    }
    while (carrying.length && Date.now() - carrying[0].at > 3000) {
      const { id } = carrying.shift();
      await call('POST', `/api/orders/${id}/status`, r.token, { status: 'PICKED_UP' });
      load.set(r.id, load.get(r.id) - 1); // count down before the server frees the slot
      if ((await call('POST', `/api/orders/${id}/status`, r.token, { status: 'DELIVERED' })).ok) delivered++;
    }
    await sleep(1000);
  }
}

async function order(customer, i) {
  await sleep((i / ORDERS) * SECONDS * 1000);
  const restaurant = actors.restaurants[i % actors.restaurants.length];
  const { json: o } = await call('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Meals', qty: 1, price: 150 }] }, { 'idempotency-key': randomUUID() });
  orders.set(o.id, Date.now());
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  await call('POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${v1}` });
  await call('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  await call('POST', `/api/orders/${o.id}/status`, restaurant.token, { status: 'READY' });
}

const started = Date.now();
const riding = riders.map(ride);
await Promise.all(actors.customers.map(order));
while (delivered < ORDERS && Date.now() - started < (SECONDS + 90) * 1000) await sleep(1000);
done = true;
await Promise.all(riding);
const doubles = [...owner.values()].filter((v) => v.length > 1).length;
console.log({ orders: orders.size, assigned: owner.size, delivered, doubleAssignments: doubles, overCapacity, errors, seconds: Math.round((Date.now() - started) / 1000) });
process.exit(doubles || overCapacity || errors || delivered < ORDERS ? 1 : 0);
