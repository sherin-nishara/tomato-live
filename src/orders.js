import { createHash, randomUUID } from 'node:crypto';
import { fail } from './errors.js';

const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};
export const STATUSES = Object.keys(TRANSITIONS);
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };

export const toJson = (o) => ({
  id: o.id, status: o.status, total: o.total, payment_status: o.payment_status,
  customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id, items: o.items,
  pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at,
});

export const canView = (user, o) =>
  user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id);

export function createOrders({ db, redis, enqueueDispatch }) {
  const publish = (o) =>
    redis.publish(`order:${o.id}`, JSON.stringify({ type: 'status', status: o.status, rider_id: o.rider_id }));

  return {
    publish,
    async get(id) {
      const [o] = await db.q('SELECT * FROM orders WHERE id=$1', [id]);
      return o || fail(404, 'NOT_FOUND', 'Order not found');
    },

    async create(customerId, key, body) {
      const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
      const [rest] = await db.q(`SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'`, [body.restaurant_id]);
      if (!rest) fail(400, 'UNKNOWN_RESTAURANT', 'restaurant_id does not match a restaurant');
      const [me] = await db.q('SELECT lat,lng FROM users WHERE id=$1', [customerId]);
      const items = body.items || [];
      const priced = items.length && items.every((i) => i.price !== undefined);
      const total = priced
        ? Math.round(items.reduce((s, i) => s + i.price * (i.qty ?? i.quantity ?? 1), 0) * 100) / 100
        : body.total ?? body.amount;
      if (!(total > 0)) fail(400, 'VALIDATION_ERROR', 'Provide items with prices, or a positive total');
      const drop = body.dropoff || body.delivery_location || body.location || (me?.lat != null ? me : rest);
      const pickup = rest.lat != null ? rest : drop;

      // The unique (customer_id, idem_key) constraint makes concurrent retries safe.
      const [created] = await db.q(
        `INSERT INTO orders(id,customer_id,restaurant_id,total,items,pickup_lat,pickup_lng,drop_lat,drop_lng,idem_key,idem_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (customer_id,idem_key) DO NOTHING RETURNING *`,
        [randomUUID(), customerId, body.restaurant_id, total, JSON.stringify(items),
          pickup.lat, pickup.lng, drop.lat, drop.lng, key, hash]);
      if (created) return { order: created, replayed: false };
      const [prev] = await db.q('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [customerId, key]);
      if (prev.idem_hash !== hash) fail(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was used with a different body');
      return { order: prev, replayed: true };
    },

    async transition(user, id, next) {
      const order = await db.tx(async (t) => {
        const [o] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id]);
        if (!o) fail(404, 'NOT_FOUND', 'Order not found');
        if (user.role !== 'admin' && !canView(user, o)) fail(403, 'FORBIDDEN', 'Not your order');
        const allowed = TRANSITIONS[o.status][next];
        if (!allowed) fail(409, 'INVALID_TRANSITION', `Cannot move from ${o.status} to ${next}`);
        if (!allowed.includes(user.role)) fail(403, 'FORBIDDEN', `${user.role} cannot set ${next}`);
        if (next === 'ACCEPTED' && o.payment_status !== 'PAID') fail(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
        if (next === 'PICKED_UP' && !o.rider_id) fail(409, 'INVALID_TRANSITION', 'No rider assigned');
        if (next === 'CANCELLED') {
          await t(`UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING'`, [id]);
        }
        if (o.rider_id && (next === 'CANCELLED' || next === 'DELIVERED')) {
          await t('UPDATE riders SET active_load = active_load - 1 WHERE id=$1', [o.rider_id]);
        }
        const refund = next === 'CANCELLED' && o.payment_status === 'PAID';
        const [u] = await t(
          `UPDATE orders SET status=$2, ${STAMP[next]}=now()${refund ? `, payment_status='REFUND_DUE'` : ''}
           WHERE id=$1 RETURNING *`, [id, next]);
        return u;
      });
      await publish(order);
      if (order.status === 'READY') await enqueueDispatch(order.id).catch((e) => console.error('enqueue', e.message));
      return order;
    },
  };
}
