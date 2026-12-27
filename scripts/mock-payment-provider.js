// Usage: node scripts/mock-payment-provider.js <order_id> <amount>
import { randomUUID } from 'node:crypto';
import { signPayload } from '../src/payments.js';

const [orderId, amount] = process.argv.slice(2);
const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: Number(amount) } });
const res = await fetch(`${process.env.BASE_URL || 'http://localhost:3000'}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': signPayload(process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test', raw) },
  body: raw,
});
console.log(res.status, await res.text());
