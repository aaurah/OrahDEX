/**
 * Reserved/system ledger identities. These rows are operated by the platform
 * itself (liquidity/arb bots, treasury); no external caller may ever act as
 * one, regardless of walletSource or address format. Comparison is
 * case-insensitive and whitespace-trimmed so casing variants cannot slip past.
 */
export const RESERVED_LEDGER_IDENTITIES = Object.freeze([
  "BOT_LIQUIDITY_ENGINE",
  "BOT_ARB_ENGINE",
  "EXCHANGE_TREASURY",
]);

const RESERVED = new Set(RESERVED_LEDGER_IDENTITIES);

export function isReservedLedgerIdentity(value) {
  if (typeof value !== "string") return false;
  return RESERVED.has(value.trim().toUpperCase());
}

export function assertNotReservedLedgerIdentity(value) {
  if (isReservedLedgerIdentity(value)) {
    throw new Error("RESERVED_LEDGER_IDENTITY: system ledger rows cannot be used by callers");
  }
}
