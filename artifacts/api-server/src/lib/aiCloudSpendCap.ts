/**
 * aiCloudSpendCap.ts — DB-persisted global daily cloud AI spend cap
 * (re-audit 15 C2).
 *
 * Per-address/per-IP cloud caps in nftAiGenerator live in process memory:
 * they reset on restart and multiply across instances, so a Sybil/IP
 * rotation could burn unbounded provider spend. This store is the global
 * backstop: one row per UTC day holding only counts (estimated spend in
 * USD micros + job count — no address, prompt, IP or key material).
 *
 * Reservation is a single atomic conditional upsert, so concurrent
 * instances cannot both spend past the cap: the row lock serialises the
 * UPDATE and the WHERE clause refuses the increment that would cross it.
 * Callers must fail closed on any error from reserve() — if the cap
 * cannot be checked, no paid generation may start.
 */

export interface CloudSpendClient {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface CloudSpendReservation {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  /** Estimated cost of this one generation, USD (> 0). */
  costUsd: number;
  /** Global daily cap, USD (>= 0; 0 disables cloud generation). */
  capUsd: number;
}

export interface CloudSpendStore {
  /** Atomically reserve costUsd against the day's cap. True = reserved. */
  reserve: (input: CloudSpendReservation) => Promise<boolean>;
}

const MICROS = 1_000_000;

export function createDbCloudSpendStore(client: CloudSpendClient): CloudSpendStore {
  let tableReady: Promise<void> | null = null;

  function ensureTable(): Promise<void> {
    if (!tableReady) {
      tableReady = client
        .query(
          `CREATE TABLE IF NOT EXISTS ai_cloud_spend_daily (
             day DATE PRIMARY KEY,
             spent_usd_micros BIGINT NOT NULL DEFAULT 0,
             job_count BIGINT NOT NULL DEFAULT 0,
             updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
           )`,
        )
        .then(() => undefined)
        .catch((err) => {
          // Do not cache failure: a later request may succeed once the
          // DB is back. This request still fails closed via the throw.
          tableReady = null;
          throw err;
        });
    }
    return tableReady;
  }

  return {
    async reserve({ day, costUsd, capUsd }: CloudSpendReservation): Promise<boolean> {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("invalid spend-cap day");
      if (!Number.isFinite(costUsd) || costUsd <= 0) throw new Error("invalid spend-cap cost");
      if (!Number.isFinite(capUsd) || capUsd < 0) throw new Error("invalid spend-cap cap");
      const costMicros = Math.ceil(costUsd * MICROS);
      const capMicros = Math.floor(capUsd * MICROS);
      // A single job that alone exceeds the cap can never reserve; answer
      // without touching the DB (still fail-closed: no generation).
      if (costMicros > capMicros) return false;
      await ensureTable();
      const { rows } = await client.query(
        `INSERT INTO ai_cloud_spend_daily (day, spent_usd_micros, job_count)
         SELECT $1::date, $2::bigint, 1 WHERE $2::bigint <= $3::bigint
         ON CONFLICT (day) DO UPDATE
           SET spent_usd_micros = ai_cloud_spend_daily.spent_usd_micros + EXCLUDED.spent_usd_micros,
               job_count = ai_cloud_spend_daily.job_count + 1,
               updated_at = now()
           WHERE ai_cloud_spend_daily.spent_usd_micros + EXCLUDED.spent_usd_micros <= $3::bigint
         RETURNING day`,
        [day, costMicros, capMicros],
      );
      return rows.length === 1;
    },
  };
}
