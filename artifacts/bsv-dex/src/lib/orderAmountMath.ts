export type DecimalRounding = "reject" | "floor" | "ceil";

const MAX_DECIMAL_INPUT_LENGTH = 100;

function expandDecimal(value: string | number): string {
  let input = String(value).trim();
  if (input.startsWith(".")) input = `0${input}`;
  if (/^[+-]?\.\d/.test(input)) input = input.replace(".", "0.");
  if (input.endsWith(".")) input = input.slice(0, -1);
  if (input.length > MAX_DECIMAL_INPUT_LENGTH) throw new Error("Amount is out of range");

  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(input);
  if (!match) throw new Error("Enter a valid decimal amount");
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 36) {
    throw new Error("Amount is out of range");
  }

  const sign = match[1] ?? "";
  const whole = match[2] ?? "0";
  const fraction = match[3] ?? "";
  const digits = `${whole}${fraction}`;
  const point = whole.length + exponent;
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

export function decimalToUnits(
  value: string | number,
  decimals: number,
  rounding: DecimalRounding = "reject",
): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error("Invalid asset precision");
  }

  const text = expandDecimal(value);
  if (text.startsWith("-")) throw new Error("Amounts must be positive");
  const [whole = "0", fraction = ""] = text.split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction)) {
    throw new Error("Enter a valid decimal amount");
  }

  const excess = fraction.slice(decimals);
  if (rounding === "reject" && /[1-9]/.test(excess)) {
    throw new Error(`Amount has more than ${decimals} decimal places`);
  }

  const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
  const scale = 10n ** BigInt(decimals);
  let units = BigInt(whole) * scale + BigInt(kept || "0");
  if (rounding === "ceil" && /[1-9]/.test(excess)) units += 1n;
  return units;
}

export function unitsToDecimal(units: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error("Invalid asset precision");
  }
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const scale = 10n ** BigInt(decimals);
  const whole = absolute / scale;
  const fraction = decimals === 0
    ? ""
    : (absolute % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

export function normalizeOrderPrice(
  price: string | number,
  side: "buy" | "sell",
): string {
  return unitsToDecimal(decimalToUnits(price, 18, side === "buy" ? "floor" : "ceil"), 18);
}

export function stepOrderPrice(
  price: string | number,
  direction: -1 | 1,
  side: "buy" | "sell",
): string {
  const current = decimalToUnits(normalizeOrderPrice(price, side), 18, "reject");
  const step = current / 1_000n || 1n;
  const next = direction < 0
    ? (current > step ? current - step : 1n)
    : current + step;
  return unitsToDecimal(next, 18);
}

export function floorOrderQuantity(quantity: string | number): string {
  return unitsToDecimal(decimalToUnits(quantity, 18, "floor"), 18);
}

/** Direct take-liquidity mapping: tap an ask to buy, tap a bid to sell. */
export function orderbookTapSide(bookSide: "bid" | "ask"): "buy" | "sell" {
  return bookSide === "ask" ? "buy" : "sell";
}

/**
 * Exact cumulative quantity through book level `uptoIndex` (inclusive),
 * summed in 18-decimal base units — never float addition, which leaves
 * dust remainders. Levels beyond the index are ignored.
 */
export function cumulativeOrderQuantity(
  quantities: readonly (string | number)[],
  uptoIndex: number,
): string {
  if (!Number.isInteger(uptoIndex) || uptoIndex < 0 || uptoIndex >= quantities.length) {
    throw new Error("Invalid orderbook level");
  }
  let total = 0n;
  for (let i = 0; i <= uptoIndex; i++) {
    total += decimalToUnits(quantities[i]!, 18, "floor");
  }
  return unitsToDecimal(total, 18);
}

export function percentOfUnits(balance: bigint, percent: number): bigint {
  if (balance < 0n || !Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new Error("Invalid balance percentage");
  }
  return balance * BigInt(percent) / 100n;
}

export function maxBuyBaseUnits(
  quoteBalance: bigint,
  priceUnits: bigint,
  networkReserve = 0n,
  feeBps = 0n,
): bigint {
  if (quoteBalance < 0n || priceUnits <= 0n || networkReserve < 0n ||
      feeBps < 0n || feeBps > 10_000n || quoteBalance <= networkReserve) return 0n;
  // Reserve network gas first, then conservatively leave a trading-fee
  // allowance. This is unspent wallet capacity, not an extra fee charged.
  const quoteBudget = (quoteBalance - networkReserve) * 10_000n / (10_000n + feeBps);
  return quoteBudget * 10n ** 18n / priceUnits;
}

export function limitBuyQuoteUnits(baseUnits: bigint, priceUnits: bigint): bigint {
  if (baseUnits < 0n || priceUnits < 0n) throw new Error("Amounts must be positive");
  const product = baseUnits * priceUnits;
  const scale = 10n ** 18n;
  return product / scale + (product % scale === 0n ? 0n : 1n);
}
