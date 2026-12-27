import { travelSeconds } from './geo.js';

const PREP_SECONDS = 15 * 60;
const ASSIGN_SECONDS = 60;

export function eta(o, rider) {
  if (o.status === 'DELIVERED') return 0;
  if (o.status === 'CANCELLED') return null;
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  if (o.status === 'PICKED_UP') return travelSeconds(rider || pickup, drop);
  const prep = o.status === 'READY' ? 0
    : Math.max(60, PREP_SECONDS - (o.accepted_at ? (Date.now() - new Date(o.accepted_at)) / 1000 : 0));
  const toPickup = rider ? travelSeconds(rider, pickup) : ASSIGN_SECONDS + 300;
  return Math.round(Math.max(prep, toPickup) + travelSeconds(pickup, drop));
}

// One Redis subscriber shared by every SSE connection in this process.
export function createHub(redis) {
  const sub = redis.duplicate();
  const channels = new Map();
  const streams = new Set();
  sub.on('message', (ch, msg) => channels.get(ch)?.forEach((fn) => fn(JSON.parse(msg))));
  return {
    streams,
    async subscribe(ch, fn) {
      if (!channels.has(ch)) channels.set(ch, new Set());
      channels.get(ch).add(fn);
      await sub.subscribe(ch);
      return () => {
        const set = channels.get(ch);
        set?.delete(fn);
        if (set && !set.size) { channels.delete(ch); sub.unsubscribe(ch).catch(() => {}); }
      };
    },
    close() { streams.forEach((end) => end()); sub.disconnect(); },
  };
}

export async function stream({ hub, orders, locations }, orderId, req, reply) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive', 'x-accel-buffering': 'no',
  });
  let order, rider = null, riderId = null, unRider = null, unOrder = null, closed = false;
  const timers = [];
  const send = (event, data) => !closed && res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, order_id: orderId, ...data })}\n\n`);
  const end = () => {
    if (closed) return;
    closed = true;
    timers.forEach(clearInterval);
    unOrder?.(); unRider?.();
    hub.streams.delete(end);
    res.end();
  };
  hub.streams.add(end);
  res.on('close', end);

  const onLocation = (m) => {
    rider = { lat: m.lat, lng: m.lng };
    send('location', { rider_id: riderId, location: rider, eta_seconds: eta(order, rider), at: m.at });
  };
  // Re-read from the database so the stream never reports a stale or out-of-order status.
  const refresh = async (event) => {
    order = await orders.get(orderId);
    if (order.rider_id && order.rider_id !== riderId) {
      riderId = order.rider_id;
      unRider?.();
      unRider = await hub.subscribe(`rider:${riderId}`, onLocation);
      rider = await locations.position(riderId);
    }
    send(event, {
      status: order.status, rider_id: order.rider_id,
      location: rider && { lat: rider.lat, lng: rider.lng }, eta_seconds: eta(order, rider),
    });
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) end();
  };
  let chain = Promise.resolve();
  const queue = (event) => { chain = chain.then(() => !closed && refresh(event)).catch((e) => { console.error('sse', e.message); end(); }); return chain; };
  try {
    unOrder = await hub.subscribe(`order:${orderId}`, () => queue('status')); // subscribe before reading: no gap
    await queue('snapshot');
  } catch (e) {
    console.error('sse', e.message);
    return end();
  }
  if (closed) return;
  timers.push(setInterval(() => send('eta', { status: order.status, eta_seconds: eta(order, rider) }), 10_000));
  timers.push(setInterval(() => res.write(': ping\n\n'), 15_000));
}
