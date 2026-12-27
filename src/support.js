import { fail } from './errors.js';
import { eta } from './tracking.js';

const mins = (from, to = Date.now()) => (from ? Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000)) : null);

const REASONS = {
  PAYMENT_PENDING: 'payment has not been confirmed',
  RESTAURANT_SLOW_ACCEPT: 'the restaurant is taking long to accept',
  KITCHEN_DELAY: 'the kitchen is taking longer than usual',
  NO_RIDER_AVAILABLE: 'no rider has accepted the order yet',
  PICKUP_DELAY: 'the assigned rider has not picked it up yet',
  RIDER_OFFLINE: 'we have lost the rider location signal',
  IN_TRANSIT_DELAY: 'the trip to you is taking longer than expected',
};

// Deterministic rules over stored timestamps. Used by ops and by the support agent.
export function classifyDelay(o, rider) {
  const r = [];
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return r;
  if (o.status === 'PLACED' && o.payment_status !== 'PAID' && mins(o.created_at) >= 3) r.push('PAYMENT_PENDING');
  if (o.status === 'PLACED' && o.payment_status === 'PAID' && mins(o.paid_at) >= 3) r.push('RESTAURANT_SLOW_ACCEPT');
  if (o.status === 'ACCEPTED' && mins(o.accepted_at) >= 20) r.push('KITCHEN_DELAY');
  if (o.status === 'READY' && !o.rider_id && mins(o.ready_at) >= 2) r.push('NO_RIDER_AVAILABLE');
  if (o.status === 'READY' && o.rider_id && mins(o.assigned_at) >= 10) r.push('PICKUP_DELAY');
  if (o.rider_id && !rider?.online) r.push('RIDER_OFFLINE');
  if (o.status === 'PICKED_UP' && mins(o.picked_up_at) >= 30) r.push('IN_TRANSIT_DELAY');
  return r;
}

async function facts({ orders, locations }, o) {
  const rider = o.rider_id ? await locations.position(o.rider_id) : null;
  const seconds = eta(o, rider);
  return {
    order_id: o.id, status: o.status, payment_status: o.payment_status, rider_assigned: !!o.rider_id,
    eta_minutes: seconds === null ? null : Math.ceil(seconds / 60), minutes_since_order: mins(o.created_at),
    delay_reasons: classifyDelay(o, rider),
    timeline: Object.fromEntries(['created', 'paid', 'accepted', 'ready', 'assigned', 'picked_up', 'delivered', 'cancelled']
      .map((k) => [k, o[`${k}_at`]]).filter(([, v]) => v)),
  };
}

const PHRASE = {
  PLACED: 'has been placed and is waiting for the restaurant to accept it',
  ACCEPTED: 'has been accepted and is being prepared',
  READY: 'is ready at the restaurant',
  PICKED_UP: 'has been picked up and is on the way',
  DELIVERED: 'has been delivered',
  CANCELLED: 'has been cancelled',
};

export function template(f, question) {
  let s = `Your order ${PHRASE[f.status]}.`;
  if (f.status === 'PLACED' && f.payment_status !== 'PAID') s = 'Your order has been placed, but payment has not been confirmed yet.';
  if (f.status === 'READY') s += f.rider_assigned ? ' A rider has been assigned.' : ' We are still finding a rider.';
  if (f.eta_minutes) s += ` Estimated arrival is in about ${f.eta_minutes} minutes.`;
  if (/why|late|delay/i.test(question)) {
    s += f.delay_reasons.length
      ? ` Likely cause of delay: ${f.delay_reasons.map((r) => REASONS[r]).join('; ')}.`
      : ' Our records show no specific delay at this stage.';
  }
  return s;
}

// Reject model text that claims a status the database does not show.
const CLAIMS = { DELIVERED: /\bdelivered\b/i, PICKED_UP: /picked[ -]?up|on (the|its) way|out for delivery/i, CANCELLED: /cancell?ed/i };
export const grounded = (text, status) => Object.entries(CLAIMS).every(([s, re]) => s === status || !re.test(text));

async function askModel(cfg, question, getFacts) {
  const tools = [{
    name: 'get_order_status',
    description: 'Real status, ETA, timeline and delay reasons for the order in question.',
    input_schema: { type: 'object', properties: {} },
  }];
  const messages = [{ role: 'user', content: question }];
  let used = false;
  for (let i = 0; i < 3; i++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'x-api-key': cfg.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: cfg.anthropicModel, max_tokens: 1000, tools, messages,
        ...(i === 0 ? { tool_choice: { type: 'tool', name: 'get_order_status' } } : {}),
        system: 'You are a food delivery support agent. State only facts returned by the tool. Never guess a status, time or cause. If the data does not answer the question, say so. Reply in two or three sentences.',
      }),
    });
    if (!res.ok) throw new Error(`model ${res.status}`);
    const { content } = await res.json();
    const calls = content.filter((c) => c.type === 'tool_use');
    if (!calls.length) return used ? content.filter((c) => c.type === 'text').map((c) => c.text).join(' ').trim() : null;
    used = true;
    messages.push({ role: 'assistant', content });
    const data = JSON.stringify(await getFacts());
    messages.push({ role: 'user', content: calls.map((c) => ({ type: 'tool_result', tool_use_id: c.id, content: data })) });
  }
  return null;
}

export function createSupport(deps) {
  const { db, cfg, locations } = deps;
  return {
    async ask(user, { question, order_id: orderId }) {
      const where = user.role === 'admin' ? 'TRUE' : 'customer_id=$1';
      const params = user.role === 'admin' ? [] : [user.id];
      if (orderId) params.push(orderId);
      // Ownership is enforced here, outside the model.
      const [o] = await db.q(
        `SELECT * FROM orders WHERE ${where}${orderId ? ` AND id=$${params.length}` : ''} ORDER BY created_at DESC LIMIT 1`, params);
      if (!o) fail(404, 'NOT_FOUND', 'No matching order found');
      const f = await facts(deps, o);
      let answer = null;
      let mode = 'rules';
      if (cfg.anthropicKey) {
        try {
          const text = await askModel(cfg, question, async () => f);
          if (text && grounded(text, f.status)) { answer = text; mode = 'llm'; }
        } catch (e) {
          console.error('support model', e.message);
        }
      }
      return {
        answer: answer || template(f, question), mode, order_id: f.order_id, status: f.status,
        eta_minutes: f.eta_minutes, delay_reasons: f.delay_reasons, tools_used: ['get_order_status'],
      };
    },
    async delays() {
      const rows = await db.q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500`);
      const out = [];
      for (const o of rows) {
        const reasons = classifyDelay(o, o.rider_id ? await locations.position(o.rider_id) : null);
        if (reasons.length) out.push({ order_id: o.id, status: o.status, age_minutes: mins(o.created_at), reasons });
      }
      const summary = {};
      out.flatMap((d) => d.reasons).forEach((r) => (summary[r] = (summary[r] || 0) + 1));
      return { summary, orders: out };
    },
  };
}
