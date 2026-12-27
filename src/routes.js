import { randomUUID } from 'node:crypto';
import { requireRole, sign, hashPassword, checkPassword } from './auth.js';
import { fail } from './errors.js';
import { toJson, canView, STATUSES } from './orders.js';
import { verifySignature, handlePayment } from './payments.js';
import { eta, stream } from './tracking.js';

const str = { type: 'string', minLength: 1, maxLength: 200 };
const lat = { type: 'number', minimum: -90, maximum: 90 };
const lng = { type: 'number', minimum: -180, maximum: 180 };
const point = { type: 'object', required: ['lat', 'lng'], properties: { lat, lng } };
const obj = (properties, required = []) => ({ type: 'object', properties, required });

export default async function routes(app, deps) {
  const { cfg, db, redis, orders, dispatch, locations, support } = deps;
  const auth = (...roles) => requireRole(cfg, ...roles);
  const route = (method, url, { roles, tags, summary, body, params, headers, querystring, config }, handler) =>
    app.route({
      method, url, config, handler,
      ...(roles ? { onRequest: auth(...roles) } : {}),
      schema: {
        tags: [tags], summary, ...(roles ? { security: [{ bearer: [] }] } : {}),
        ...(body ? { body } : {}), ...(params ? { params } : {}), ...(headers ? { headers } : {}),
        ...(querystring ? { querystring } : {}),
      },
    });
  const own = (req) => { if (req.user.id !== req.params.id) fail(403, 'FORBIDDEN', 'Not your rider account'); };

  app.get('/', { schema: { hide: true } }, (req, reply) => reply.redirect('/docs'));
  app.get('/health', { schema: { tags: ['ops'] } }, async () => {
    await db.q('SELECT 1');
    await redis.ping();
    return { ok: true };
  });

  const creds = { email: { type: 'string', format: 'email', maxLength: 200 }, password: { type: 'string', minLength: 8, maxLength: 100 } };
  const tight = { rateLimit: { max: 20, timeWindow: '1 minute' } };
  route('POST', '/api/auth/register', {
    tags: 'auth', summary: 'Register a customer, restaurant or rider', config: tight,
    body: obj({ ...creds, role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, name: str, location: point, capacity: { type: 'integer', minimum: 1, maximum: 5 } }, ['email', 'password', 'role']),
  }, async (req, reply) => {
    const b = req.body;
    const user = { id: randomUUID(), role: b.role };
    await db.tx(async (t) => {
      const [row] = await t(
        `INSERT INTO users(id,role,name,email,password_hash,lat,lng) VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [user.id, b.role, b.name, b.email.toLowerCase(), hashPassword(b.password), b.location?.lat, b.location?.lng]);
      if (!row) fail(409, 'EMAIL_TAKEN', 'Email already registered');
      if (b.role === 'rider') await t('INSERT INTO riders(id,capacity) VALUES($1,$2)', [user.id, b.capacity || 2]);
    });
    reply.code(201);
    return { id: user.id, role: user.role, token: sign(cfg, user) };
  });

  route('POST', '/api/auth/login', { tags: 'auth', summary: 'Log in', config: tight, body: obj(creds, ['email', 'password']) },
    async (req) => {
      const [u] = await db.q('SELECT id,role,password_hash FROM users WHERE email=$1', [req.body.email.toLowerCase()]);
      if (!u || !checkPassword(req.body.password, u.password_hash)) fail(401, 'UNAUTHENTICATED', 'Wrong email or password');
      return { id: u.id, role: u.role, token: sign(cfg, u) };
    });

  route('POST', '/api/orders', {
    roles: ['customer'], tags: 'orders', summary: 'Create an order (idempotent)',
    headers: obj({ 'idempotency-key': str }, ['idempotency-key']),
    body: obj({
      restaurant_id: str,
      items: { type: 'array', maxItems: 50, items: obj({ name: str, qty: { type: 'integer', minimum: 1, maximum: 100 }, quantity: { type: 'integer', minimum: 1, maximum: 100 }, price: { type: 'number', minimum: 0 } }) },
      total: { type: 'number', exclusiveMinimum: 0 }, amount: { type: 'number', exclusiveMinimum: 0 },
      dropoff: point, delivery_location: point, location: point,
    }, ['restaurant_id']),
  }, async (req, reply) => {
    const { order, replayed } = await orders.create(req.user.id, req.headers['idempotency-key'], req.body);
    reply.code(replayed ? 200 : 201);
    if (replayed) reply.header('idempotent-replayed', 'true');
    return toJson(order);
  });

  route('GET', '/api/orders/:id', { roles: [], tags: 'orders', summary: 'Get an order' }, async (req) => {
    const o = await orders.get(req.params.id);
    if (!canView(req.user, o)) fail(403, 'FORBIDDEN', 'Not your order');
    const rider = o.rider_id ? await locations.position(o.rider_id) : null;
    return { ...toJson(o), rider_location: rider, eta_seconds: eta(o, rider) };
  });

  route('POST', '/api/orders/:id/status', {
    roles: ['customer', 'restaurant', 'rider', 'admin'], tags: 'orders', summary: 'Move an order through its state machine',
    body: obj({ status: { type: 'string', enum: STATUSES } }, ['status']),
  }, async (req) => toJson(await orders.transition(req.user, req.params.id, req.body.status)));

  route('GET', '/api/orders/:id/track', {
    roles: [], tags: 'tracking', summary: 'SSE stream: snapshot, status, location, eta events',
    querystring: obj({ token: { type: 'string', maxLength: 2000 } }), config: { queryToken: true, rateLimit: false },
  }, async (req, reply) => {
    const o = await orders.get(req.params.id);
    if (!canView(req.user, o)) fail(403, 'FORBIDDEN', 'Not your order');
    await stream(deps, o.id, req, reply);
  });

  route('POST', '/api/riders/:id/location', {
    roles: ['rider'], tags: 'riders', summary: 'Location ping (every 5 s)', body: point,
  }, async (req) => {
    own(req);
    await locations.ping(req.user.id, req.body.lat, req.body.lng);
    return { ok: true };
  });

  route('GET', '/api/riders/:id/offers', { roles: ['rider'], tags: 'riders', summary: 'Open offers' }, async (req) => {
    own(req);
    const offers = await db.q(
      `SELECT id AS offer_id, order_id, expires_at FROM offers
       WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`, [req.user.id]);
    return { offers };
  });

  route('GET', '/api/riders/:id/route', { roles: ['rider'], tags: 'riders', summary: 'Optimised stop order for carried orders' },
    async (req) => { own(req); return dispatch.route(req.user.id); });

  route('GET', '/api/surge', {
    roles: [], tags: 'ops', summary: 'Demand against free riders around a point',
    querystring: obj({ lat, lng }, ['lat', 'lng']),
  }, async (req) => dispatch.surge(req.query));

  route('POST', '/api/riders/:id/offers/:offerId/accept', { roles: ['rider'], tags: 'riders', summary: 'Accept an offer' },
    async (req) => {
      own(req);
      const { order, repeat } = await dispatch.accept(req.user.id, req.params.offerId);
      if (!repeat) await orders.publish(order);
      return toJson(order);
    });

  route('POST', '/api/payments/webhook', {
    tags: 'payments', summary: 'Signed payment webhook (X-Signature: t=..,v1=..)', config: { rateLimit: false },
  }, async (req) => {
    verifySignature(cfg.webhookSecret, req.headers['x-signature'], req.rawBody || Buffer.alloc(0));
    const e = req.body;
    if (typeof e?.id !== 'string' || typeof e?.type !== 'string') fail(400, 'VALIDATION_ERROR', 'Event id and type are required');
    if (e.type !== 'payment.succeeded') return { received: true, ignored: true };
    if (typeof e.data?.order_id !== 'string' || typeof e.data?.amount !== 'number') {
      fail(400, 'VALIDATION_ERROR', 'data.order_id and numeric data.amount are required');
    }
    return handlePayment(db, e);
  });

  route('POST', '/api/support/ask', {
    roles: ['customer', 'admin'], tags: 'support', summary: 'Ask about an order',
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    body: obj({ question: { type: 'string', minLength: 1, maxLength: 500 }, order_id: str }, ['question']),
  }, async (req) => support.ask(req.user, req.body));

  route('GET', '/api/admin/delays', { roles: ['admin'], tags: 'ops', summary: 'Delayed orders classified by reason' },
    async () => support.delays());

  if (cfg.enableEval) {
    const count = { type: 'integer', minimum: 0, maximum: 500 };
    route('POST', '/api/eval/actors', {
      tags: 'eval', summary: 'Test hook: create actors', config: { rateLimit: false },
      body: obj({ riders: count, restaurants: count, customers: count, near: point, rider_capacity: { type: 'integer', minimum: 1, maximum: 10 } }, ['near']),
    }, async (req) => {
      const { near, rider_capacity: capacity = 2 } = req.body;
      const jitter = () => (Math.random() - 0.5) * 0.02; // about +/- 1 km
      const out = { riders: [], restaurants: [], customers: [] };
      await db.tx(async (t) => {
        for (const role of ['rider', 'restaurant', 'customer']) {
          for (let i = 0; i < (req.body[`${role}s`] || 0); i++) {
            const user = { id: randomUUID(), role };
            await t('INSERT INTO users(id,role,name,lat,lng) VALUES($1,$2,$3,$4,$5)',
              [user.id, role, `eval-${role}-${i}`, near.lat + jitter(), near.lng + jitter()]);
            if (role === 'rider') await t('INSERT INTO riders(id,capacity) VALUES($1,$2)', [user.id, capacity]);
            out[`${role}s`].push({ id: user.id, token: sign(cfg, user), ...(role === 'rider' ? { capacity } : {}) });
          }
        }
      });
      return out;
    });
  }
}
