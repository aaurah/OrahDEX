import { formatUnits, parseUnits } from "./money.js";

const SCALE = 10n ** 18n;

/**
 * Dust remainder threshold: 0.00000001 base units (the minimum order
 * size). A partial fill can leave a sub-minimum remainder (e.g.
 * 1.013196e-12 A8 after the 2026-12-28 pilot fill) that can never
 * match again. Such remainders stay escrow-backed and cancellable by
 * their maker for an exact refund — they are only excluded from the
 * displayed book and from matching, never written off or swept.
 */
export const DUST_REMAINDER_RAW = 10n ** 10n; // 1e-8 at 18 decimals

export function isDustRemainderRaw(quantityRaw: bigint): boolean {
  return quantityRaw > 0n && quantityRaw < DUST_REMAINDER_RAW;
}

/** Matchable = positive and not sub-minimum dust (book/readiness agree). */
export function isMatchableQuantity(value: string | number): boolean {
  try {
    const raw = parseUnits(expandOrderDecimal(value), 18);
    return raw >= DUST_REMAINDER_RAW;
  } catch { return false; }
}

function expandOrderDecimal(value: string | number): string {
  const input = String(value).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(input);
  if (!match || input.length > 100) throw new Error("Invalid order amount");
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 36) {
    throw new Error("Order amount is out of range");
  }
  const sign = match[1] ?? "";
  const whole = match[2] ?? "0";
  const digits = `${whole}${match[3] ?? ""}`;
  const point = whole.length + exponent;
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Normalize a limit price to contract precision without weakening the user's limit. */
export function normalizeOrderPrice(value: string | number, side: "buy" | "sell"): string {
  const text = expandOrderDecimal(value);
  if (text.startsWith("-")) throw new Error("Order price must be positive");
  const [whole = "0", fraction = ""] = text.split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction)) throw new Error("Invalid order price");
  const kept = fraction.slice(0, 18).padEnd(18, "0");
  let raw = BigInt(whole) * SCALE + BigInt(kept || "0");
  if (side === "sell" && /[1-9]/.test(fraction.slice(18))) raw += 1n;
  if (raw <= 0n) throw new Error("Order price must be positive");
  return formatUnits(raw, 18);
}

/** Expand decimal notation without introducing Number.toFixed() binary noise. */
export function orderDecimal(value: string | number): string {
  const expanded = expandOrderDecimal(value);
  const normalized = expanded.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const raw = parseUnits(normalized, 18);
  if (raw <= 0n || raw >= 10n ** 36n) throw new Error("Order amount is out of range");
  return formatUnits(raw, 18);
}

export function aggregateExactOrderbookLevels(
  rows: Array<{ side: string; price: string | null; remainingQuantity: string }>,
  depth: number,
): { bids: Array<{ price: string; quantity: string }>; asks: Array<{ price: string; quantity: string }> } {
  const bidAmounts = new Map<string, bigint>();
  const askAmounts = new Map<string, bigint>();
  for (const row of rows) {
    if (row.side !== "buy" && row.side !== "sell") continue;
    try {
      const price = orderDecimal(row.price ?? "");
      const quantity = orderDecimal(row.remainingQuantity);
      // Sub-minimum dust remainders are not matchable liquidity; keep
      // them out of the displayed book (funds stay escrowed/cancellable).
      if (isDustRemainderRaw(parseUnits(quantity, 18))) continue;
      const levels = row.side === "buy" ? bidAmounts : askAmounts;
      levels.set(price, (levels.get(price) ?? 0n) + parseUnits(quantity, 18));
    } catch {
      // Invalid legacy rows must not make the valid book unavailable.
    }
  }
  const makeLevels = (levels: Map<string, bigint>, descending: boolean) =>
    [...levels.entries()]
      .map(([price, quantity]) => ({ price, priceRaw: parseUnits(price, 18), quantity }))
      .sort((a, b) => descending
        ? a.priceRaw > b.priceRaw ? -1 : a.priceRaw < b.priceRaw ? 1 : 0
        : a.priceRaw < b.priceRaw ? -1 : a.priceRaw > b.priceRaw ? 1 : 0)
      .slice(0, Math.max(0, depth))
      .map(({ price, quantity }) => ({ price, quantity: formatUnits(quantity, 18) }));
  return {
    bids: makeLevels(bidAmounts, true),
    asks: makeLevels(askAmounts, false),
  };
}

/** Check an incoming buy/sell limit against the actual counterparty fill price. */
export function orderPriceAllowsFill(
  side: "buy" | "sell",
  limitPriceRaw: bigint,
  fillPriceRaw: bigint,
): boolean {
  if (limitPriceRaw <= 0n || fillPriceRaw <= 0n) return false;
  return side === "buy" ? fillPriceRaw <= limitPriceRaw : fillPriceRaw >= limitPriceRaw;
}

/** Remaining ledger reserve after an immediate-or-cancel market order partially fills. */
export function remainingIocLockRaw(params: {
  side: "buy" | "sell";
  reservedRaw: bigint;
  filledBaseRaw: bigint;
  filledQuoteRaw: bigint;
}): bigint {
  const remaining = params.side === "buy"
    ? params.reservedRaw - params.filledQuoteRaw
    : params.reservedRaw - params.filledBaseRaw;
  return remaining > 0n ? remaining : 0n;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/**
 * Mirror the deployed escrow's price bounds: buyer rounds down, seller up.
 * A tiny base-asset remainder is preferable to violating either signed limit.
 * Does not change orders or send transactions.
 */
export function planEvmOrderbookFill(params: {
  maxBaseAmount: bigint;
  buyPrice: bigint;
  sellPrice: bigint;
  makerPrice: bigint;
}): { baseAmount: bigint; quoteAmount: bigint } | null {
  const { buyPrice, sellPrice, makerPrice } = params;
  if (params.maxBaseAmount <= 0n || sellPrice <= 0n || buyPrice < sellPrice ||
      makerPrice < sellPrice || makerPrice > buyPrice) return null;
  let baseAmount = params.maxBaseAmount;
  let buyerMax = baseAmount * buyPrice / SCALE;
  let sellerMin = (baseAmount * sellPrice + SCALE - 1n) / SCALE;
  if (sellerMin > buyerMax) {
    // At equal prices a fill must have an exactly representable quote amount.
    // This also provides a bounded, non-iterative fallback for narrow spreads.
    const quantum = SCALE / gcd(sellPrice, SCALE);
    baseAmount -= baseAmount % quantum;
    if (baseAmount === 0n) return null;
    buyerMax = baseAmount * buyPrice / SCALE;
    sellerMin = (baseAmount * sellPrice + SCALE - 1n) / SCALE;
  }
  const makerQuote = (baseAmount * makerPrice + SCALE - 1n) / SCALE;
  const quoteAmount = makerQuote > buyerMax ? buyerMax : makerQuote;
  if (quoteAmount <= 0n || quoteAmount < sellerMin) return null;
  return { baseAmount, quoteAmount };
}
