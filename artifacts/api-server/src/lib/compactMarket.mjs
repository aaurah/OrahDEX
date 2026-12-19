// List-view market row: only the fields the markets/portfolio lists read.
// Full rows are ~330 B; compact ~130 B. Shipping fees/tick/min/max/status for
// 67k rows made /api/markets 22 MB and hung phones parsing it.
const sig = (x) => (x ? Number(x.toPrecision(10)) : 0);

export function toCompactMarket(m) {
  return {
    symbol: m.symbol,
    baseAsset: m.baseAsset,
    quoteAsset: m.quoteAsset,
    lastPrice: sig(m.lastPrice),
    priceChangePercent24h: Math.round(m.priceChangePercent24h * 1e4) / 1e4,
    volume24h: Math.round(m.volume24h * 100) / 100,
    high24h: sig(m.high24h),
    low24h: sig(m.low24h),
    ...(m.marketCap ? { marketCap: m.marketCap } : {}),
    type: m.type,
  };
}
