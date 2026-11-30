import { CHAIN_TOKEN_ADDRESSES, TOKEN_DECIMALS } from "./onChainLiquidity";
import type { ReownSwapCoin } from "./reown-appkit";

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

function finitePositive(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function finiteNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function marketParts(market: PriceMarket): { base: string; quote: string } {
  const parts = String(market.symbol ?? "").toUpperCase().split("/");
  return {
    base: String(market.baseAsset ?? market.base ?? parts[0] ?? "").toUpperCase(),
    quote: String(market.quoteAsset ?? market.quote ?? parts[1] ?? "").toUpperCase(),
  };
}

function approvedEthereumToken(coin: ReownSwapCoin): boolean {
  const symbol = coin.symbol.trim().toUpperCase();
  const address = coin.address.split(":").pop()?.toLowerCase();
  const approvedAddress = CHAIN_TOKEN_ADDRESSES[1]?.[symbol]?.toLowerCase();

  return coin.chainId === 1 &&
    symbol !== "ETH" &&
    Boolean(address && approvedAddress && address === approvedAddress) &&
    Number(coin.decimals) === 18 &&
    TOKEN_DECIMALS[symbol] === 18;
}

/**
 * Build Ethereum order-book options only when Reown's token metadata matches
 * OrahDEX's escrow allowlist and an active, enabled native TOKEN/ETH spot pair
 * already exists. Token-list membership or a cross-price is not a market.
 */
export function buildReownOrderbookMarkets(
  coins: ReownSwapCoin[],
  markets: PriceMarket[],
): ReownOrderbookMarket[] {
  const prices = new Map<string, PricePoint>();

  for (const market of markets) {
    if (market.type !== "spot" || market.enabled !== true || market.status !== "active") continue;
    const { base, quote } = marketParts(market);
    if (!base || !quote) continue;
    const price = finitePositive(market.lastPrice ?? market.price);
    if (!price) continue;

    const key = `${base}/${quote}`;
    const candidate = {
      price,
      change: finiteNumber(market.priceChangePercent24h ?? market.chg),
    };
    if (!prices.has(key)) prices.set(key, candidate);
  }

  const result = new Map<string, ReownOrderbookMarket>();
  for (const coin of coins) {
    if (!approvedEthereumToken(coin)) continue;
    const base = coin.symbol.trim().toUpperCase();
    const symbol = `${base}/ETH`;

    const pricePoint = prices.get(symbol);
    if (!pricePoint || pricePoint.price <= 0) continue;

    result.set(symbol, {
      symbol,
      baseAsset: base,
      quoteAsset: "ETH",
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
