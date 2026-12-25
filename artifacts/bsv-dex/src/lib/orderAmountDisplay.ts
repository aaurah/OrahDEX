export function formatExactOrderAmount(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return raw || "—";
  const [whole = "0", fraction = ""] = raw.split(".");
  const normalizedWhole = whole.replace(/^0+(?=\d)/, "");
  const normalizedFraction = fraction.replace(/0+$/, "");
  return normalizedFraction
    ? `${normalizedWhole}.${normalizedFraction}`
    : normalizedWhole;
}

export function subtractExactOrderAmounts(left: unknown, right: unknown): string | null {
  const leftText = String(left ?? "");
  const rightText = String(right ?? "");
  if (!/^\d+(?:\.\d+)?$/.test(leftText) || !/^\d+(?:\.\d+)?$/.test(rightText)) return null;
  const leftParts = leftText.split(".");
  const rightParts = rightText.split(".");
  const decimals = Math.max(leftParts[1]?.length ?? 0, rightParts[1]?.length ?? 0);
  const scale = 10n ** BigInt(decimals);
  const toRaw = (parts: string[]) =>
    BigInt(parts[0] || "0") * scale +
    BigInt((parts[1] || "").padEnd(decimals, "0") || "0");
  const difference = toRaw(leftParts) - toRaw(rightParts);
  if (difference < 0n) return "0";
  const whole = (difference / scale).toString();
  const fraction = decimals
    ? (difference % scale).toString().padStart(decimals, "0").replace(/0+$/, "")
    : "";
  return fraction ? `${whole}.${fraction}` : whole;
}

export function isPositiveOrderAmount(value: unknown): boolean {
  const raw = String(value ?? "").trim();
  return /^\d+(?:\.\d+)?$/.test(raw) && /[1-9]/.test(raw.replace(".", ""));
}
