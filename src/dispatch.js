import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { fail } from './errors.js';
import { km } from './geo.js';

export function createDispatch({ db, redis, locations, cfg, queueName = 'dispatch' }) {
  const connection = redis.duplicate({ maxRetriesPerRequest: null });
  const workerConnection = redis.duplicate({ maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection });
  let worker, timer, sweeping = false;
  const opts = { removeOnComplete: true, removeOnFail: true };
  // jobId de-duplicates identical pending jobs
  const enqueue = (orderId) => queue.add('dispatch', { orderId }, { ...opts, jobId: `d-${orderId}` });

  // Offer one READY order to one rider. Idempotent, so duplicate jobs are harmless.
  async function dispatch(orderId) {
    const [o] = await db.q(`SELECT * FROM orders WHERE id=$1 AND status='READY' AND rider_id IS NULL`, [orderId]);
    if (!o) return null;
    const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
    const near = await locations.nearest(pickup);
    if (!near.length) return null;

    // Batching: prefer a nearby rider already collecting from this restaurant for a close-by drop.
    const mates = await db.q(
      `SELECT rider_id, drop_lat, drop_lng FROM orders
       WHERE restaurant_id=$1 AND status='READY' AND rider_id = ANY($2)`, [o.restaurant_id, near]);
    const batch = new Set(mates
      .filter((m) => km({ lat: m.drop_lat, lng: m.drop_lng }, { lat: o.drop_lat, lng: o.drop_lng }) <= 1.5)
      .map((m) => m.rider_id));
    const ranked = [...near.filter((id) => batch.has(id)), ...near.filter((id) => !batch.has(id))];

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
    enqueue, dispatch, accept, sweep,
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
