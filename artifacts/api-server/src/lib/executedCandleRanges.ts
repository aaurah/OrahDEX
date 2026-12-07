import { pool } from "@workspace/db";

export type ExecutionCandle = { time: number; open: number; high: number; low: number; close: number; volume: number };
// The canonical trades ledger is populated after settlement, not from open orders.
const completedFill = "price > 0 AND quantity > 0 AND txid IS NOT NULL AND txid <> '' AND txid NOT LIKE 'htlc-pending-%'";

/** Latest completed fill plus actual 24-hour trade statistics, never quote data. */
export async function fetchConfirmedTradeTicker(symbol: string, now = Math.floor(Date.now() / 1000)) {
  const { rows } = await pool.query(
    `SELECT latest.price, latest.timestamp, stats.high, stats.low, stats.volume, stats.quote_volume,
       (SELECT price FROM trades WHERE symbol=$1 AND ${completedFill}
        AND timestamp >= (to_timestamp($2-86400) AT TIME ZONE 'UTC')
        AND timestamp <= (to_timestamp($2) AT TIME ZONE 'UTC')
        ORDER BY timestamp,id LIMIT 1) AS open
     FROM (
       SELECT price,timestamp FROM trades WHERE symbol=$1 AND ${completedFill}
       AND timestamp <= (to_timestamp($2) AT TIME ZONE 'UTC')
       ORDER BY timestamp DESC,id DESC LIMIT 1
     ) latest CROSS JOIN LATERAL (
       SELECT MAX(price) AS high, MIN(price) AS low, SUM(quantity) AS volume, SUM(total) AS quote_volume
       FROM trades WHERE symbol=$1 AND ${completedFill}
       AND timestamp >= (to_timestamp($2-86400) AT TIME ZONE 'UTC')
       AND timestamp <= (to_timestamp($2) AT TIME ZONE 'UTC')
     ) stats`, [symbol, now],
  );
  const row = rows[0];
  if (!row) return null;
  const last = Number(row.price);
  if (!(Number.isFinite(last) && last > 0)) throw new Error("Invalid confirmed trade price");
  const open = row.open == null ? null : Number(row.open);
  const change = open != null && open > 0 ? last - open : null;
  return {
    symbol, lastPrice: last, lastPriceExact: String(row.price),
    lastTradeAt: row.timestamp, priceSource: "orahdex-confirmed-fills" as const,
    openPrice: open, highPrice: row.high == null ? null : Number(row.high),
    lowPrice: row.low == null ? null : Number(row.low),
    volume: Number(row.volume ?? 0), volume24h: Number(row.volume ?? 0),
    quoteVolume: Number(row.quote_volume ?? 0),
    priceChange: change,
    priceChangePercent: change != null && open ? change / open * 100 : null,
    priceChangeSource: open ? "orahdex-confirmed-fills" : null,
  };
}
export const candleSeconds: Record<string, number> = {
  "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
  "1h": 3600, "2h": 7200, "4h": 14400, "6h": 21600, "12h": 43200,
  "1d": 86400, "3d": 259200, "1w": 604800, "1M": 2592000,
};
export function candleBucket(time: number, interval: string): number {
  if (interval === "1M") {
    const date = new Date(time * 1000);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  }
  const seconds = candleSeconds[interval] ?? 3600;
  const offset = interval === "1w" ? 345600 : 0; // Monday, UTC
  return Math.floor((time - offset) / seconds) * seconds + offset;
}

/** Read canonical completed fills; return at most one aggregated row per bar. */
export async function fetchExecutedCandleRanges(
  symbol: string, interval: string, requestedLimit: number, now = Math.floor(Date.now() / 1000),
): Promise<ExecutionCandle[]> {
  const limit = Math.max(1, Math.min(1500, Number.isFinite(requestedLimit) ? Math.floor(requestedLimit) : 200));
  const normalized = candleSeconds[interval] ? interval : "1h";
  const seconds = candleSeconds[normalized];
  const current = candleBucket(now, normalized);
  const date = new Date(current * 1000);
  const since = normalized === "1M"
    ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - limit + 1, 1) / 1000
    : current - (limit - 1) * seconds;
  const { rows } = await pool.query(
    `WITH eligible AS (
       SELECT id, timestamp, price, quantity,
         (CASE WHEN $5 = '1M' THEN EXTRACT(EPOCH FROM date_trunc('month', timestamp))
               WHEN $5 = '1w' THEN FLOOR((EXTRACT(EPOCH FROM timestamp)-345600)/604800)*604800+345600
               ELSE FLOOR(EXTRACT(EPOCH FROM timestamp)/$6::numeric)*$6::numeric END)::bigint AS bucket_sec
       FROM trades
       WHERE symbol = $1
         AND timestamp >= (to_timestamp($2) AT TIME ZONE 'UTC')
         AND timestamp <= (to_timestamp($3) AT TIME ZONE 'UTC')
         AND ${completedFill}
     ), ranked AS (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY bucket_sec ORDER BY timestamp,id) AS first_fill,
                 ROW_NUMBER() OVER (PARTITION BY bucket_sec ORDER BY timestamp DESC,id DESC) AS last_fill
       FROM eligible
     )
     SELECT bucket_sec AS time,
       MAX(price) FILTER (WHERE first_fill=1) AS open,
       MAX(price) AS high, MIN(price) AS low,
       MAX(price) FILTER (WHERE last_fill=1) AS close, SUM(quantity) AS volume
     FROM ranked GROUP BY bucket_sec ORDER BY bucket_sec DESC LIMIT $4`,
    [symbol, since, now, limit, normalized, seconds],
  );
  return rows.map(row => {
    const candle = Object.fromEntries(["time", "open", "high", "low", "close", "volume"]
      .map(key => [key, Number(row[key])])) as ExecutionCandle;
    if (!valid(candle)) throw new Error("Invalid executed-trade candle data.");
    return candle;
  }).sort((a, b) => a.time - b.time);
}
function valid(bar: ExecutionCandle): boolean {
  return Number.isSafeInteger(bar.time) && bar.time > 0 &&
    [bar.open, bar.high, bar.low, bar.close].every(price => Number.isFinite(price) && price > 0) &&
    Number.isFinite(bar.volume) && bar.volume >= 0 &&
    bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close);
}

/** Executions widen their own time bucket; a live quote never erases a fill. */
export function mergeExecutedCandleRanges(
  reference: ExecutionCandle[], executions: ExecutionCandle[], interval: string,
  livePrice: number, limit: number, now = Math.floor(Date.now() / 1000),
): ExecutionCandle[] {
  const current = candleBucket(now, interval);
  const bars = new Map<number, ExecutionCandle>();
  for (const bar of reference) {
    if (!valid(bar)) continue;
    const time = candleBucket(bar.time, interval);
    if (time <= current) bars.set(time, { ...bar, time });
  }
  for (const fill of executions) {
    if (!valid(fill) || fill.time > current) continue;
    const time = candleBucket(fill.time, interval);
    const base = bars.get(time);
    bars.set(time, base ? { ...base, high: Math.max(base.high, fill.high),
      low: Math.min(base.low, fill.low), volume: fill.volume } : { ...fill, time });
  }
  if (bars.size && Number.isFinite(livePrice) && livePrice > 0) {
    const bar = bars.get(current);
    bars.set(current, bar ? { ...bar, close: livePrice, high: Math.max(bar.high, livePrice),
      low: Math.min(bar.low, livePrice) } :
      { time: current, open: livePrice, high: livePrice, low: livePrice, close: livePrice, volume: 0 });
  }
  return [...bars.values()].sort((a, b) => a.time - b.time).slice(-Math.max(1, limit));
}
