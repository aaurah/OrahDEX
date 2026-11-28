import { formatUnits, parseUnits } from "./money.js";

const SCALE = 10n ** 18n;

/** Expand decimal notation without introducing Number.toFixed() binary noise. */
export function orderDecimal(value: string | number): string {
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new Error("Invalid order amount");
  const exponent = Number(match[3] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 36 || text.length > 100) {
    throw new Error("Order amount is out of range");
  }
  const digits = match[1] + (match[2] ?? "");
  const point = match[1].length + exponent;
  const expanded = point <= 0
    ? `0.${"0".repeat(-point)}${digits}`
    : point >= digits.length
      ? digits + "0".repeat(point - digits.length)
      : `${digits.slice(0, point)}.${digits.slice(point)}`;
  const normalized = expanded.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const raw = parseUnits(normalized, 18);
  if (raw <= 0n || raw >= 10n ** 36n) throw new Error("Order amount is out of range");
  return formatUnits(raw, 18);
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
