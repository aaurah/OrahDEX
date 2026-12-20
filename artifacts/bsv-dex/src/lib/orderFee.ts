/**
 * FE02: the order form must derive its fee from the configuration that will
 * actually charge it, never from a hard-coded label.
 *
 * - Ethereum wallet-orderbook route: the escrow contract's feeBps, read back
 *   through /orders/evm-settlement/config.
 * - Every other order-book route: the per-market takerFee the API returns for
 *   the pair (the same markets.taker_fee the matching engine charges).
 *
 * The 0.30% AMM/swap fee is a different product and must never label an
 * order-book fee. When the applicable config cannot be read, the fee is
 * unknown — the UI says so instead of inventing a percentage.
 */

export type OrderFeeSource = "ethereum-escrow" | "market-config" | "unknown";

export interface OrderFee {
  /** Fraction, e.g. 0.001 = 0.10%. Null when config is unreadable. */
  rate: number | null;
  source: OrderFeeSource;
  /** Display label derived from `rate`, e.g. "0.10%". Null when unknown. */
  label: string | null;
}

/** Sanity bound: a configured rate above 10% is treated as unreadable config. */
const MAX_FEE_RATE = 0.1;

export function validFeeRate(value: unknown): number | null {
  const rate = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof rate !== "number" || !Number.isFinite(rate)) return null;
  if (rate < 0 || rate > MAX_FEE_RATE) return null;
  return rate;
}

export function feeRateFromBps(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  // Escrow feeBps is bounded at 200 (2%) by the readiness checks.
  if (value < 0 || value > 200) return null;
  return value / 10_000;
}

export function formatFeePercent(rate: number): string {
  const pct = rate * 100;
  // Keep at least two decimals (0.10%, 0.30%) and trim trailing zeros beyond
  // that (0.025% stays exact, 0.1000% does not appear).
  const fixed = pct.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".00");
  const [whole, fraction = ""] = fixed.split(".");
  return `${whole}.${fraction.padEnd(2, "0")}%`;
}

export function resolveOrderFee(input: {
  walletOrderbookAvailable: boolean;
  escrowFeeBps?: unknown;
  marketTakerFee?: unknown;
}): OrderFee {
  if (input.walletOrderbookAvailable) {
    // The escrow contract charges this route; the market taker fee does not
    // apply and must not be substituted when the contract fee is unreadable.
    const rate = feeRateFromBps(input.escrowFeeBps);
    return rate === null
      ? { rate: null, source: "unknown", label: null }
      : { rate, source: "ethereum-escrow", label: formatFeePercent(rate) };
  }
  const rate = validFeeRate(input.marketTakerFee);
  return rate === null
    ? { rate: null, source: "unknown", label: null }
    : { rate, source: "market-config", label: formatFeePercent(rate) };
}

/** Estimated fee amount, or null when the rate is unknown. */
export function estimateOrderFee(total: number, fee: OrderFee): number | null {
  if (fee.rate === null || !Number.isFinite(total) || total <= 0) return null;
  return total * fee.rate;
}
