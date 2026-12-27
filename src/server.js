import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const cfg = loadConfig();
if (process.env.NODE_ENV === 'production' && cfg.jwtSecret === 'dev-only-secret') {
  throw new Error('Set JWT_SECRET in production');
}
const app = await buildApp(cfg, { logger: { level: process.env.LOG_LEVEL || 'warn' } });
await app.listen({ port: cfg.port, host: '0.0.0.0' });
console.log(`Tomato Live on :${cfg.port}  docs at /docs`);
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => app.close().then(() => process.exit(0)));
