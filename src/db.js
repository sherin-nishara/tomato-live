import pg from 'pg';

pg.types.setTypeParser(1700, Number); // NUMERIC -> number

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id text PRIMARY KEY, role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text, email text UNIQUE, password_hash text, lat double precision, lng double precision);
CREATE TABLE IF NOT EXISTS riders(
  id text PRIMARY KEY REFERENCES users(id), capacity int NOT NULL CHECK (capacity > 0),
  active_load int NOT NULL DEFAULT 0, CONSTRAINT load_within_capacity CHECK (active_load BETWEEN 0 AND capacity));
CREATE TABLE IF NOT EXISTS orders(
  id text PRIMARY KEY, customer_id text NOT NULL REFERENCES users(id), restaurant_id text NOT NULL REFERENCES users(id),
  rider_id text REFERENCES riders(id), status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING', total numeric(12,2) NOT NULL, items jsonb NOT NULL,
  pickup_lat double precision NOT NULL, pickup_lng double precision NOT NULL,
  drop_lat double precision NOT NULL, drop_lng double precision NOT NULL,
  idem_key text NOT NULL, idem_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), paid_at timestamptz, accepted_at timestamptz, ready_at timestamptz,
  assigned_at timestamptz, picked_up_at timestamptz, delivered_at timestamptz, cancelled_at timestamptz,
  UNIQUE (customer_id, idem_key));
CREATE INDEX IF NOT EXISTS orders_waiting ON orders(ready_at) WHERE status='READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_rider ON orders(rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE TABLE IF NOT EXISTS offers(
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders(id), rider_id text NOT NULL REFERENCES riders(id),
  status text NOT NULL DEFAULT 'PENDING', expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers(order_id) WHERE status='PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer ON offers(order_id) WHERE status='ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers(rider_id) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id);
CREATE TABLE IF NOT EXISTS payment_events(id text PRIMARY KEY, order_id text, received_at timestamptz DEFAULT now());
`;

export async function createDb(url) {
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL || 20) });
  pool.on('error', (e) => console.error('pg pool error', e.message));
  const q = async (sql, params) => (await pool.query(sql, params)).rows;
  const tx = async (fn) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(async (sql, params) => (await c.query(sql, params)).rows);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  };
  await tx(async (t) => { await t('SELECT pg_advisory_xact_lock(727274)'); await t(SCHEMA); });
  return { q, tx, close: () => pool.end() };
}
