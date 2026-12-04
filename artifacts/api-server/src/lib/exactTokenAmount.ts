// Exact conversion for unsigned token amounts. Never round user input.
export function toAtomicAmount(amount: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("Invalid token decimals");
  if (amount.length > 340 || !/^\d+(?:\.\d+)?$/.test(amount)) throw new Error("Invalid decimal amount");
  const [whole, fraction = ""] = amount.split(".");
  if (fraction.length > decimals) throw new Error("Amount exceeds token precision");
  const atomic = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (atomic <= 0n || atomic >= (1n << 256n)) throw new Error("Amount outside supported range");
  return atomic.toString();
}
