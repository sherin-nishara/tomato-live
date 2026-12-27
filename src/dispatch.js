import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { fail } from './errors.js';
import { batchCost, plan, timeline } from './route.js';

export function createDispatch({ db, redis, locations, cfg, queueName = 'dispatch' }) {
  const connection = redis.duplicate({ maxRetriesPerRequest: null });
  const workerConnection = redis.duplicate({ maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection });
  let worker, timer, sweeping = false;
  const opts = { removeOnComplete: true, removeOnFail: true };
  // jobId de-duplicates identical pending jobs
  const enqueue = (orderId) => queue.add('dispatch', { orderId }, { ...opts, jobId: `d-${orderId}` });

  // Surge: more orders waiting around a point than riders there with free capacity.
  async function surge(point) {
    const near = await locations.nearest(point);
    const dLat = cfg.radiusKm / 111;
    const dLng = dLat / Math.max(0.1, Math.cos((point.lat * Math.PI) / 180));
    const [{ waiting }] = await db.q(
      `SELECT count(*)::int AS waiting FROM orders WHERE status='READY' AND rider_id IS NULL
       AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
      [point.lat - dLat, point.lat + dLat, point.lng - dLng, point.lng + dLng]);
    const [{ free }] = await db.q(
      'SELECT count(*)::int AS free FROM riders WHERE id = ANY($1) AND active_load < capacity', [near]);
    const active = waiting >= 3 && waiting > free;
    return { active, waiting_orders: waiting, free_riders: free, radius_km: active ? cfg.radiusKm * 1.5 : cfg.radiusKm };
  }

  async function carriedBy(riderIds) {
    const rows = await db.q(
      `SELECT * FROM orders WHERE rider_id = ANY($1) AND status IN ('READY','PICKED_UP') ORDER BY assigned_at`, [riderIds]);
    return rows.reduce((m, o) => m.set(o.rider_id, [...(m.get(o.rider_id) || []), o]), new Map());
  }

  // Riders who can add this order to their route with a small detour come first, cheapest first.
  async function rank(order, near, surging) {
    const limit = surging ? 600 : 300; // seconds; a surge tolerates longer detours
    const carried = await carriedBy(near);
    const batch = [];
    for (const [riderId, orders] of carried) {
      const pos = await locations.position(riderId);
      if (!pos) continue;
      const cost = batchCost(pos, orders, order);
      if (cost.added <= limit && cost.delay <= limit) batch.push({ riderId, added: cost.added });
    }
    batch.sort((x, y) => x.added - y.added);
    const first = batch.map((x) => x.riderId);
    return [...first, ...near.filter((id) => !first.includes(id))];
  }

  async function route(riderId) {
    const pos = await locations.position(riderId);
    const orders = (await carriedBy([riderId])).get(riderId) || [];
    if (!pos || !orders.length) return { stops: [], total_seconds: 0 };
    const stops = timeline(pos, plan(pos, orders));
    return { stops, total_seconds: stops.at(-1).eta_seconds };
  }

  // Offer one READY order to one rider. Idempotent, so duplicate jobs are harmless.
  async function dispatch(orderId) {
    const [o] = await db.q(`SELECT * FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL`, [orderId]);
    if (!o) return null;
    const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
    const pressure = await surge(pickup);
    const near = await locations.nearest(pickup, pressure.radius_km);
    if (!near.length) return null;
    const ranked = await rank(o, near, pressure.active);

    const offer = await db.tx(async (t) => {
      // Lock order: always the order row first, then the rider row.
      const [locked] = await t(
        `SELECT id FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL FOR UPDATE`, [orderId]);
      if (!locked) return null;
      const [open] = await t(`SELECT id FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId]);
      if (open) return null;
      const skip = new Set((await t(
        `SELECT rider_id FROM offers WHERE order_id=$1 AND created_at > clock_timestamp() - $2 * interval '1 ms'`,
        [orderId, cfg.reofferCooldownMs])).map((r) => r.rider_id));
      const free = new Set((await t(
        `SELECT r.id FROM riders r WHERE r.id = ANY($1) AND r.active_load +
           (SELECT count(*) FROM offers f WHERE f.rider_id=r.id AND f.status='PENDING') < r.capacity`,
        [ranked])).map((r) => r.id));

      for (const riderId of ranked) {
        if (skip.has(riderId) || !free.has(riderId)) continue;
        // SKIP LOCKED: a rider being claimed by a parallel job is passed over.
        const [r] = await t('SELECT capacity, active_load FROM riders WHERE id=$1 FOR UPDATE SKIP LOCKED', [riderId]);
        if (!r) continue;
        // Re-count under the lock: pending offers reserve capacity.
        const [{ n }] = await t(`SELECT count(*)::int AS n FROM offers WHERE rider_id=$1 AND status='PENDING'`, [riderId]);
        if (r.active_load + n >= r.capacity) continue;
        const [created] = await t(
          `INSERT INTO offers(id,order_id,rider_id,expires_at,created_at)
           VALUES($1,$2,$3, clock_timestamp() + $4 * interval '1 ms', clock_timestamp()) RETURNING *`,
          [randomUUID(), orderId, riderId, cfg.offerTtlMs]);
        return created;
      }
      return null;
    });

    if (offer) {
      await queue.add('expire', { offerId: offer.id }, { ...opts, delay: cfg.offerTtlMs + 50 });
    }
    return offer;
  }

  async function expire(offerId) {
    const [row] = await db.q(
      `UPDATE offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING' AND expires_at <= clock_timestamp()
       RETURNING order_id`, [offerId]);
    if (row) await enqueue(row.order_id);
  }

  async function accept(riderId, offerId) {
    const result = await db.tx(async (t) => {
      const [f] = await t('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
      if (!f) fail(404, 'NOT_FOUND', 'Offer not found');
      const [o] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [f.order_id]);
      const [offer] = await t(
        'SELECT status, expires_at <= clock_timestamp() AS late FROM offers WHERE id=$1 FOR UPDATE', [offerId]);
      if (offer.status === 'ACCEPTED') return { order: o, repeat: true }; // safe client retry
      if (offer.status === 'PENDING' && offer.late) {
        await t(`UPDATE offers SET status='EXPIRED' WHERE id=$1`, [offerId]);
        return { expired: true, orderId: o.id }; // commit the expiry, then reject
      }
      if (offer.status === 'EXPIRED') fail(409, 'OFFER_EXPIRED', 'Offer timed out');
      if (offer.status !== 'PENDING' || o.status !== 'READY' || o.rider_id) {
        fail(409, 'OFFER_UNAVAILABLE', 'Order is no longer available');
      }
      const [r] = await t(
        'UPDATE riders SET active_load = active_load + 1 WHERE id=$1 AND active_load < capacity RETURNING id', [riderId]);
      if (!r) fail(409, 'CAPACITY_FULL', 'Rider is at capacity');
      await t(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
      const [updated] = await t('UPDATE orders SET rider_id=$2, assigned_at=now() WHERE id=$1 RETURNING *', [o.id, riderId]);
      return { order: updated };
    });
    if (result.expired) {
      await enqueue(result.orderId).catch(() => {});
      fail(409, 'OFFER_EXPIRED', 'Offer timed out');
    }
    return result;
  }

  // Backstop: recovers lost jobs, retries waiting orders, drops silent riders.
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      await locations.sweepOffline();
      await db.q(`UPDATE offers SET status='EXPIRED' WHERE status='PENDING' AND expires_at <= clock_timestamp()`);
      const waiting = await db.q(
        `SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
         ORDER BY ready_at LIMIT 500`);
      if (waiting.length) {
        await queue.addBulk(waiting.map((w) => ({ name: 'dispatch', data: { orderId: w.id }, opts: { ...opts, jobId: `d-${w.id}` } })));
      }
    } catch (e) {
      console.error('sweep', e.message);
    } finally {
      sweeping = false;
    }
  }

  return {
    enqueue, dispatch, accept, sweep, surge, route,
    start() {
      worker = new Worker(queueName, (job) => (job.name === 'expire' ? expire(job.data.offerId) : dispatch(job.data.orderId)),
        { connection: workerConnection, concurrency: 10 });
      worker.on('failed', (_, e) => console.error('dispatch job failed', e.message));
      worker.on('error', (e) => console.error('worker', e.message));
      timer = setInterval(sweep, cfg.sweepMs);
    },
    async close() {
      clearInterval(timer);
      await worker?.close();
      await queue.close();
      connection.disconnect();
      workerConnection.disconnect();
    },
  };
}
