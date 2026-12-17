export interface ReownOrderbookMarket {
  symbol: string;
  baseAsset: string;
  quoteAsset: "ETH";
  lastPrice: number;
  priceChangePercent24h: number;
  type: "spot";
  network: "ethereum";
  reownOrderbook: true;
  swapOnly: false;
}

interface PriceMarket {
  symbol?: string;
  baseAsset?: string;
  quoteAsset?: string;
  base?: string;
  quote?: string;
  lastPrice?: number | string;
  price?: number | string;
  priceChangePercent24h?: number | string;
  chg?: number | string;
  type?: string;
  enabled?: boolean;
  status?: string;
}

interface PricePoint {
  price: number;
  change: number;
}

export interface ReferenceTickerPoint {
  price: number;
  change: number;
  source: string;
}

function finitePositive(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function finiteNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function readReownReferenceTicker(value: unknown): ReferenceTickerPoint | null {
  if (typeof value !== "object" || value === null) return null;
  const ticker = value as {
    lastPrice?: unknown;
    priceChangePercent24h?: unknown;
    source?: unknown;
  };
  const source = typeof ticker.source === "string" ? ticker.source.trim() : "";
  const normalizedSource = source.toLowerCase();
  if (!source || normalizedSource === "orahdex-confirmed-fills" || normalizedSource === "orderbook-snapshots") {
    return null;
  }

  const price = finitePositive(ticker.lastPrice);
  if (
    ticker.priceChangePercent24h === null ||
    ticker.priceChangePercent24h === undefined ||
    ticker.priceChangePercent24h === ""
  ) return null;
  const change = Number(ticker.priceChangePercent24h);
  if (!price || !Number.isFinite(change)) return null;
  return { price, change, source };
}

function verifiedEthereumPairs(pairs: unknown): Set<string> {
  if (!Array.isArray(pairs)) return new Set();
  return new Set(
    pairs.flatMap((value) => {
      if (typeof value !== "string") return [];
      const pair = value.trim().toUpperCase();
      const match = /^([A-Z0-9.]+)\/ETH$/.exec(pair);
      if (!match || match[1] === "ETH") return [];
      return [pair];
    }),
  );
}

function marketParts(market: PriceMarket): { base: string; quote: string } {
  const parts = String(market.symbol ?? "").toUpperCase().split("/");
  return {
    base: String(market.baseAsset ?? market.base ?? parts[0] ?? "").toUpperCase(),
    quote: String(market.quoteAsset ?? market.quote ?? parts[1] ?? "").toUpperCase(),
  };
}

/**
 * Build Ethereum order-book options from the server-verified settlement pair
 * list and the matching active, priced market rows. The server verifies token
 * contracts and decimals; Reown's optional swap-token catalog is not a market
 * registry and must not hide an otherwise eligible order-book pair.
 */
export function buildReownOrderbookMarkets(
  supportedPairs: unknown,
  markets: PriceMarket[],
): ReownOrderbookMarket[] {
  const supported = verifiedEthereumPairs(supportedPairs);
  if (!supported.size) return [];

  const prices = new Map<string, PricePoint>();

  for (const market of markets) {
    if (market.enabled !== true || market.status !== "active") continue;
    const { base, quote } = marketParts(market);
    if (!base || quote !== "ETH") continue;
    const symbol = `${base}/${quote}`;
    if (!supported.has(symbol)) continue;
    const price = finitePositive(market.lastPrice ?? market.price);
    if (!price) continue;

    const candidate = {
      price,
      change: finiteNumber(market.priceChangePercent24h ?? market.chg),
    };
    if (!prices.has(symbol)) prices.set(symbol, candidate);
  }

  const result = new Map<string, ReownOrderbookMarket>();
  for (const symbol of supported) {
    const [base, quote] = symbol.split("/");
    const pricePoint = prices.get(symbol);
    if (!pricePoint || pricePoint.price <= 0) continue;

    result.set(symbol, {
      symbol,
      baseAsset: base,
      quoteAsset: quote as "ETH",
      lastPrice: pricePoint.price,
      priceChangePercent24h: pricePoint.change,
      type: "spot",
      network: "ethereum",
      reownOrderbook: true,
      swapOnly: false,
    });
  }

  return [...result.values()].sort((a, b) => a.baseAsset.localeCompare(b.baseAsset));
}
