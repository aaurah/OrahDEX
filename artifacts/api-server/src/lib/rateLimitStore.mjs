/**
 * Postgres-backed express-rate-limit store: shared across instances
 * (default MemoryStore is per-process, so N instances = N× limit).
 * Fail-safe: on DB error increment reports over-limit (429) rather than
 * silently allowing unlimited financial writes. Table created lazily,
 * additive only.
 */
export function createPgRateLimitStore(query, prefix = "rl") {
  let windowMs = 60_000, limit = 30, ready = null;
  const key = (k) => `${prefix}:${String(k).slice(0, 200)}`;
  async function ensure() {
    if (!ready) ready = query(`CREATE TABLE IF NOT EXISTS rate_limit_hits (
      key TEXT PRIMARY KEY, hits INTEGER NOT NULL, reset_at TIMESTAMPTZ NOT NULL)`);
    await ready;
  }
  return {
    localKeys: false,
    init(options) { windowMs = options.windowMs ?? windowMs; limit = options.limit ?? options.max ?? limit; },
    async increment(k) {
      try {
        await ensure();
        const { rows } = await query(
          `INSERT INTO rate_limit_hits (key, hits, reset_at) VALUES ($1, 1, now() + ($2 || ' milliseconds')::interval)
           ON CONFLICT (key) DO UPDATE SET
             hits = CASE WHEN rate_limit_hits.reset_at <= now() THEN 1 ELSE rate_limit_hits.hits + 1 END,
             reset_at = CASE WHEN rate_limit_hits.reset_at <= now() THEN now() + ($2 || ' milliseconds')::interval ELSE rate_limit_hits.reset_at END
           RETURNING hits, reset_at`, [key(k), String(windowMs)]);
        return { totalHits: rows[0].hits, resetTime: new Date(rows[0].reset_at) };
      } catch {
        ready = null; // retry table creation next time
        return { totalHits: limit + 1, resetTime: new Date(Date.now() + windowMs) };
      }
    },
    async decrement(k) {
      try { await ensure(); await query(`UPDATE rate_limit_hits SET hits = GREATEST(hits - 1, 0) WHERE key = $1`, [key(k)]); } catch {}
    },
    async resetKey(k) {
      try { await ensure(); await query(`DELETE FROM rate_limit_hits WHERE key = $1`, [key(k)]); } catch {}
    },
  };
}
