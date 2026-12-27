import { createHmac, timingSafeEqual } from 'node:crypto';
import { fail } from './errors.js';

export const signPayload = (secret, raw, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.`).update(raw).digest('hex')}`;

export function verifySignature(secret, header, raw, toleranceSec = 300) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.trim().split('=')));
  const t = Number(parts.t);
  if (!t || !/^[0-9a-f]{64}$/i.test(parts.v1 || '')) fail(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature');
  const expected = createHmac('sha256', secret).update(`${parts.t}.`).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(parts.v1, 'hex'))) fail(401, 'INVALID_SIGNATURE', 'Signature mismatch');
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) fail(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');
}

export async function handlePayment(db, event) {
  return db.tx(async (t) => {
    const { order_id: orderId, amount } = event.data;
    // The event id insert and the order update commit together, or not at all.
    const [fresh] = await t(
      'INSERT INTO payment_events(id,order_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id', [event.id, orderId]);
    if (!fresh) return { received: true, duplicate: true };
    const [o] = await t('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!o) fail(404, 'NOT_FOUND', 'Order not found');
    if (Math.abs(Number(amount) - o.total) > 0.001) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    if (o.payment_status === 'PENDING') {
      await t('UPDATE orders SET payment_status=$2, paid_at=now() WHERE id=$1',
        [orderId, o.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID']);
    }
    return { received: true, duplicate: false };
  });
}
