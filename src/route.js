import { travelSeconds } from './geo.js';

// Arrival time (seconds from now) at each stop when visited in order.
export function timeline(start, stops) {
  let at = start;
  let total = 0;
  return stops.map((s) => {
    total += travelSeconds(at, s);
    at = s;
    return { ...s, eta_seconds: total };
  });
}
const duration = (start, stops) => timeline(start, stops).at(-1)?.eta_seconds ?? 0;

// Cheapest insertion of an order into a route, keeping pickup before drop.
// With two orders this checks every valid stop sequence.
export function insert(start, stops, order) {
  const drop = { type: 'drop', order_id: order.id, lat: order.drop_lat, lng: order.drop_lng };
  const pickup = order.status === 'PICKED_UP' ? null
    : { type: 'pickup', order_id: order.id, lat: order.pickup_lat, lng: order.pickup_lng };
  let best = null;
  for (let i = 0; i <= stops.length; i++) {
    const first = pickup ? [...stops.slice(0, i), pickup, ...stops.slice(i)] : stops;
    for (let j = pickup ? i + 1 : 0; j <= first.length; j++) {
      const next = [...first.slice(0, j), drop, ...first.slice(j)];
      const seconds = duration(start, next);
      if (!best || seconds < best.seconds) best = { stops: next, seconds };
    }
    if (!pickup) break;
  }
  return best;
}

export const plan = (start, orders) => orders.reduce((stops, o) => insert(start, stops, o).stops, []);

// Extra riding time for adding an order, and the worst delay it causes to orders already carried.
export function batchCost(start, carried, order) {
  const before = plan(start, carried);
  const after = insert(start, before, order);
  const arrival = new Map(timeline(start, after.stops).map((s) => [`${s.type}:${s.order_id}`, s.eta_seconds]));
  const delay = Math.max(0, ...timeline(start, before).filter((s) => s.type === 'drop')
    .map((s) => arrival.get(`drop:${s.order_id}`) - s.eta_seconds));
  return { added: after.seconds - duration(start, before), delay };
}
