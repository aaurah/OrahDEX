// List-view market row: only the fields the markets/portfolio lists read.
// Full rows are ~330 B; compact ~130 B. Shipping fees/tick/min/max/status for
// 67k rows made /api/markets 22 MB and hung phones parsing it.
// F-11: coerce defensively — a string/missing numeric field must not throw
// (500 for the whole list) or leak NaN→null.
const num = (x) => {
  const n = typeof x === "number" ? x : Number(x);
  return Number.isFinite(n) ? n : 0;
};
const sig = (x) => {
  const n = num(x);
  return n ? Number(n.toPrecision(10)) : 0;
};

export function toCompactMarket(m) {
  const row = m ?? {};
  return {
    symbol: row.symbol,
    baseAsset: row.baseAsset,
    quoteAsset: row.quoteAsset,
    lastPrice: sig(row.lastPrice),
    priceChangePercent24h: Math.round(num(row.priceChangePercent24h) * 1e4) / 1e4,
    volume24h: Math.round(num(row.volume24h) * 100) / 100,
    high24h: sig(row.high24h),
    low24h: sig(row.low24h),
    ...(row.marketCap ? { marketCap: num(row.marketCap) } : {}),
    type: row.type,
    // MKT-02/04: provenance + readiness travel with the price so a
    // compact row can never present a reference price as observed or
    // a listing as tradable. Defaults are fail-closed.
    ...(row.priceSource ? { priceSource: row.priceSource } : {}),
    priceObserved: row.priceObserved === true,
    ...(row.priceObservedAt ? { priceObservedAt: row.priceObservedAt } : {}),
    priceReferenceOnly: row.priceReferenceOnly !== false,
    nativeTrading: row.nativeTrading === true,
    executionReady: row.executionReady === true,
  };
}
