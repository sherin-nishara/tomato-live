import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import cors from '@fastify/cors';
import Redis from 'ioredis';
import { createDb } from './db.js';
import { createLocations } from './locations.js';
import { createDispatch } from './dispatch.js';
import { createOrders } from './orders.js';
import { createSupport } from './support.js';
import { createHub } from './tracking.js';
import { envelope } from './errors.js';
import { hashPassword } from './auth.js';
import routes from './routes.js';
import { randomUUID } from 'node:crypto';

export async function buildApp(cfg, { logger = false, worker = true } = {}) {
  const db = await createDb(cfg.databaseUrl);
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: 3 });
  redis.on('error', (e) => console.error('redis', e.message));
  const locations = createLocations(redis, cfg);
  const dispatch = createDispatch({ db, redis, locations, cfg, queueName: cfg.queueName });
  const orders = createOrders({ db, redis, enqueueDispatch: dispatch.enqueue });
  const hub = createHub(redis);
  const deps = { cfg, db, redis, locations, dispatch, orders, hub };
  deps.support = createSupport(deps);

  if (cfg.adminEmail && cfg.adminPassword) {
    await db.q(`INSERT INTO users(id,role,email,password_hash) VALUES($1,'admin',$2,$3) ON CONFLICT (email) DO NOTHING`,
      [randomUUID(), cfg.adminEmail, hashPassword(cfg.adminPassword)]);
  }

  const app = Fastify({ logger, trustProxy: true, forceCloseConnections: true });
  app.setErrorHandler((err, req, reply) => {
    if (err.validation) return reply.code(400).send(envelope('VALIDATION_ERROR', err.message, err.validation));
    const status = err.statusCode || 500;
    if (status >= 500) { console.error(err); return reply.code(500).send(envelope('INTERNAL', 'Internal server error')); }
    const code = status === 429 ? 'RATE_LIMITED' : typeof err.code === 'string' && !err.code.startsWith('FST_') ? err.code : 'BAD_REQUEST';
    return reply.code(status).send(envelope(code, err.message, err.details));
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send(envelope('NOT_FOUND', 'Route not found')));

  // Keep the raw body so webhook signatures are checked over the exact bytes.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body;
    if (!body.length) return done(null, {});
    try { done(null, JSON.parse(body)); } catch { done(Object.assign(new Error('Malformed JSON'), { statusCode: 400 })); }
  });

  await app.register(cors);
  if (cfg.enableRateLimit) {
    // Keyed by token (not IP) so many riders behind one address are not throttled together.
    await app.register(rateLimit, {
      max: 600, timeWindow: '1 minute', redis,
      keyGenerator: (req) => req.headers.authorization || req.ip,
    });
  }
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order dispatch and live tracking' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(routes, deps);

  if (worker) dispatch.start();
  app.addHook('preClose', async () => hub.close());
  app.addHook('onClose', async () => {
    await dispatch.close();
    redis.disconnect();
    await db.close();
  });
  app.deps = deps;
  return app;
}
