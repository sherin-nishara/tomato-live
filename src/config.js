const env = process.env;
const num = (k, d) => (env[k] ? Number(env[k]) : d);

export const loadConfig = (over = {}) => ({
  port: num('PORT', 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET || 'dev-only-secret',
  webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEval: env.ENABLE_EVAL === 'true',
  enableRateLimit: env.RATE_LIMIT !== 'false',
  adminEmail: env.ADMIN_EMAIL,
  adminPassword: env.ADMIN_PASSWORD,
  anthropicKey: env.ANTHROPIC_API_KEY,
  anthropicModel: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
  offerTtlMs: num('OFFER_TTL_MS', 30_000),
  riderStaleMs: num('RIDER_STALE_MS', 60_000),
  radiusKm: num('DISPATCH_RADIUS_KM', 5),
  reofferCooldownMs: num('REOFFER_COOLDOWN_MS', 90_000),
  sweepMs: num('SWEEP_MS', 1000),
  ...over,
});
