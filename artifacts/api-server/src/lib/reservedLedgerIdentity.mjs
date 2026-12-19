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

/**
 * Recognised external wallet formats that may own a ledger row. Anything
 * else (usernames, reserved system ids, arbitrary strings) must never be
 * debited/credited by a caller-supplied identifier: that is how unsigned
 * callers locked/drained rows keyed by a guessed string.
 */
const RECOGNISED_WALLET_FORMATS = [
  /^0x[0-9a-fA-F]{40}$/,                                   // EVM
  /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/,                     // BSV/BTC legacy P2PKH/P2SH
  /^(bc1|tb1|ltc1)[ac-hj-np-z02-9]{11,71}$/i,              // bech32 BTC/LTC
  /^(bitcoincash:|bchtest:)?[qp][a-z0-9]{41}$/i,           // BCH cashaddr
  /^T[1-9A-HJ-NP-Za-km-z]{33}$/,                           // Tron
  /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/,                        // XRP
  /^[DLM][1-9A-HJ-NP-Za-km-z]{25,34}$/,                    // DOGE/LTC legacy
  /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,                         // Solana
];

export function isRecognisedWalletFormat(value) {
  if (typeof value !== "string") return false;
  const v = value.trim();
  if (!v || v !== value) return false;
  return RECOGNISED_WALLET_FORMATS.some((re) => re.test(v));
}

/**
 * Last-line guard for every ledger mutator / direct-SQL debit site.
 * `allowReservedSystemIdentity` is for explicit internal/system callers
 * only (admin-authenticated adjustment, bot seeded settlement) — never
 * derive it from request input.
 */
export function assertLedgerIdentityAllowed(value, opts = {}) {
  if (opts.allowReservedSystemIdentity === true) {
    // The flag waives the reserved-identity ban only for exact canonical
    // reserved ids (re-audit 13 N7). It must not waive format checks for
    // arbitrary strings, or owner mint/adjust creates garbage ledger rows.
    if (typeof value === "string" && RESERVED.has(value)) return;
    if (isReservedLedgerIdentity(value)) {
      throw new Error("RESERVED_LEDGER_IDENTITY: system identity must use its exact canonical form");
    }
  } else {
    assertNotReservedLedgerIdentity(value);
  }
  if (!isRecognisedWalletFormat(value)) {
    throw new Error("UNSUPPORTED_WALLET_FORMAT: ledger identity is not a recognised wallet format");
  }
}
