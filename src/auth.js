import jwt from 'jsonwebtoken';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { fail } from './errors.js';

export const sign = (cfg, user) => jwt.sign({ sub: user.id, role: user.role }, cfg.jwtSecret, { expiresIn: '24h' });

export const hashPassword = (pw) => {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(pw, salt, 32).toString('hex')}`;
};
export const checkPassword = (pw, stored) => {
  const [salt, hash] = String(stored).split(':');
  if (!hash) return false;
  return timingSafeEqual(scryptSync(pw, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
};

export const requireRole = (cfg, ...roles) => async (req) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.routeOptions.config?.queryToken ? req.query.token : null;
  if (!token) fail(401, 'UNAUTHENTICATED', 'Bearer token required');
  try {
    const p = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: p.sub, role: p.role };
  } catch {
    fail(401, 'UNAUTHENTICATED', 'Invalid or expired token');
  }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', `Requires role: ${roles.join(' or ')}`);
};
