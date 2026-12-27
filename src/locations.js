const GEO = 'riders:geo';
const SEEN = 'riders:seen';

export function createLocations(redis, cfg) {
  return {
    // One Redis round trip per ping, no Postgres writes.
    async ping(riderId, lat, lng) {
      const at = Date.now();
      await redis.multi()
        .geoadd(GEO, lng, lat, riderId)
        .zadd(SEEN, at, riderId)
        .publish(`rider:${riderId}`, JSON.stringify({ type: 'location', lat, lng, at }))
        .exec();
    },
    async position(riderId) {
      const [[, pos], [, seen]] = await redis.pipeline().geopos(GEO, riderId).zscore(SEEN, riderId).exec();
      if (!pos?.[0]) return null;
      return { lng: Number(pos[0][0]), lat: Number(pos[0][1]), at: Number(seen), online: Date.now() - seen < cfg.riderStaleMs };
    },
    // Online rider ids within the radius, nearest first.
    async nearest({ lat, lng }, radiusKm = cfg.radiusKm) {
      const ids = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 200);
      if (!ids.length) return [];
      const seen = await redis.zmscore(SEEN, ...ids);
      const min = Date.now() - cfg.riderStaleMs;
      return ids.filter((_, i) => Number(seen[i]) > min);
    },
    // Atomic, so a ping that lands during the sweep is never removed.
    async sweepOffline() {
      return redis.eval(
        `local s = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1000)
         for _, id in ipairs(s) do redis.call('ZREM', KEYS[1], id); redis.call('ZREM', KEYS[2], id) end
         return s`,
        2, SEEN, GEO, Date.now() - cfg.riderStaleMs);
    },
  };
}
