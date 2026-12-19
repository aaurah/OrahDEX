/**
 * ledger.ts — Single source of truth for user balances.
 *
 * All mutating operations run inside a DB transaction with SELECT FOR UPDATE
 * row locks so there is no double-spend and no "balance not cutting" bugs.
 *
 * Rules:
 *  - `available` = funds the user can trade/withdraw right now
 *  - `locked`    = funds held against open orders
 *  - LP positions are tracked separately in liquidity_positions — they do NOT
 *    appear in available or locked (no double-counting)
 */

import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import { parseUnits, formatUnits, mulDiv, pow10 } from "./money.js";
import { assertLedgerIdentityAllowed } from "./reservedLedgerIdentity.mjs";

export interface LedgerSystemOpts { allowReservedSystemIdentity?: boolean }

const LEDGER_DECIMALS = 18;
const MAX_LEDGER_AMOUNT_RAW = pow10(36) - 1n;
const MAX_LIQUIDITY_AMOUNT_RAW = parseUnits("1000000000000", LEDGER_DECIMALS);

/** P1: seeded/demo balances are allowed only in explicit demo deployments. */
export function assertSeedBalancesAllowed(context: string): void {
  if (process.env.DEMO_MODE !== "true") {
    throw new Error(`SEED_BALANCES_BLOCKED_IN_PRODUCTION:${context}`);
  }
}


// ── Types ────────────────────────────────────────────────────────────────────

export interface Balance {
  asset:     string;
  available: string;
  locked:    string;
}

export interface LpPosition {
  id:            number;
  poolId:        string;
  assetA:        string;
  assetB:        string;
  amountA:       string;
  amountB:       string;
  lpTokens:      string;
  status:        string;
  createdAt:     Date;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Normalize a wallet address for ledger storage / lookup.
 * EVM addresses (0x-prefixed) are case-insensitive on chain — the checksum
 * casing is purely a display convention. We lowercase them so a single user
 * never ends up with multiple ledger rows (one per casing variant) which
 * caused "Insufficient funds" failures when the order endpoint locked funds
 * with a different casing than the deposit credited.
 *
 * Non-EVM addresses (BSV legacy, BTC bech32, BCH cashaddr, Tron, Solana)
 * are case-sensitive and pass through unchanged.
 *
 * FIXED: Type-safe — throws on non-string input instead of returning unknown type.
 */
export function normalizeLedgerAddress(addr: unknown): string {
  if (typeof addr !== "string") {
    logger.error({ addr }, "normalizeLedgerAddress received non-string address");
    throw new Error(`Address must be a string, got ${typeof addr}`);
  }
  if (!addr.trim()) throw new Error("Address must not be empty");
  return addr.startsWith("0x") || addr.startsWith("0X")
    ? addr.toLowerCase()
    : addr;
}

/**
 * Validate and canonicalize a positive user-entered ledger amount.
 * Monetary inputs stay decimal strings until converted to exact 18-decimal
 * units; numeric JSON values are rejected because their original precision is
 * already lost before this boundary receives them.
 */
export function normalizeLedgerAmount(value: unknown, label = "amount"): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be provided as a decimal string`);
  }
  const text = value.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new Error(`${label} must be a positive decimal amount`);
  if ((match[2] ?? "").length > LEDGER_DECIMALS) {
    throw new Error(`${label} supports at most ${LEDGER_DECIMALS} decimal places`);
  }
  const amountRaw = parseUnits(text, LEDGER_DECIMALS);
  if (amountRaw <= 0n) throw new Error(`${label} must be greater than zero`);
  if (amountRaw > MAX_LEDGER_AMOUNT_RAW) {
    throw new Error(`${label} exceeds the ledger numeric limit`);
  }
  return formatUnits(amountRaw, LEDGER_DECIMALS);
}

/** The public LP route and ledger use the same exact deposit ceiling. */
export function normalizeLiquidityAmount(value: unknown, label: string): string {
  const amount = normalizeLedgerAmount(value, label);
  if (parseUnits(amount, LEDGER_DECIMALS) > MAX_LIQUIDITY_AMOUNT_RAW) {
    throw new Error(`${label} exceeds the maximum liquidity amount`);
  }
  return amount;
}

function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error("Cannot calculate square root of a negative value");
  if (value < 2n) return value;
  let estimate = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  let next = (estimate + value / estimate) >> 1n;
  while (next < estimate) {
    estimate = next;
    next = (estimate + value / estimate) >> 1n;
  }
  return estimate;
}

/**
 * Compare two 18-decimal ledger strings exactly.
 *
 * Invalid input FAILS CLOSED by throwing, never by returning `false`:
 * `false` from `lt` reads as "not less than" — i.e. "the balance is sufficient"
 * — and `false` from `gte` reads as "the balance is not sufficient". A silent
 * `false` from `lt` therefore let an unparsable balance satisfy a funding or
 * withdrawal check. Callers run inside a DB transaction, so a throw rolls the
 * attempt back and surfaces a loud error instead of moving funds.
 */
export function gte(a: string, b: string): boolean {
  try {
    return parseUnits(a, 18) >= parseUnits(b, 18);
  } catch (err) {
    logger.error({ a, b, err }, "gte: invalid decimal comparison");
    throw new Error(`INVALID_DECIMAL_COMPARISON:gte(${a},${b})`);
  }
}

export function lt(a: string, b: string): boolean {
  try {
    return parseUnits(a, 18) < parseUnits(b, 18);
  } catch (err) {
    logger.error({ a, b, err }, "lt: invalid decimal comparison");
    throw new Error(`INVALID_DECIMAL_COMPARISON:lt(${a},${b})`);
  }
}

// ── Ensure balance row exists (upsert with 0) ─────────────────────────────

async function ensureBalance(
  client: { query: Function },
  walletAddress: string,
  asset: string,
): Promise<void> {
  await client.query(
    `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
     VALUES ($1, $2, '0', '0', now())
     ON CONFLICT (wallet_address, asset_symbol) DO NOTHING`,
    [normalizeLedgerAddress(walletAddress), asset],
  );
}

// ── Get all balances for a wallet ────────────────────────────────────────────

export async function getBalances(walletAddress: string): Promise<Balance[]> {
  const { rows } = await pool.query<{ asset_symbol: string; available: string; locked: string }>(
    `SELECT asset_symbol,
            available,
            locked
     FROM user_balances
     WHERE wallet_address = $1
     ORDER BY asset_symbol`,
    [normalizeLedgerAddress(walletAddress)],
  );
  return rows
    .map(r => ({ asset: r.asset_symbol, available: r.available, locked: r.locked }))
    .filter(r => {
      try {
        return parseUnits(r.available, 18) > 0n || parseUnits(r.locked, 18) > 0n;
      } catch {
        return false;
      }
    });
}

// ── Seed initial balances (first-time user) ──────────────────────────────────
// Called once when a wallet is first seen.  Uses a deterministic PRNG so every
// fresh wallet always starts with the same amounts (reproducible seed data).

export async function seedInitialBalances(walletAddress: string): Promise<void> {
  assertSeedBalancesAllowed("seedInitialBalances");
  assertLedgerIdentityAllowed(walletAddress);
  walletAddress = normalizeLedgerAddress(walletAddress);
  function seededRng(addr: string, slot: number): number {
    let h = 0xcafe1234 ^ slot;
    for (let i = 0; i < addr.length; i++) {
      h = Math.imul(h ^ addr.charCodeAt(i), 0x9e3779b9);
      h ^= h >>> 16;
    }
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    return Math.abs(h) / 0x7fffffff;
  }
  function between(addr: string, slot: number, min: number, max: number): number {
    return min + seededRng(addr, slot) * (max - min);
  }

  const SEED_ASSETS = [
    // ── Stablecoins ────────────────────────────────────────────────────────
    { asset: "USDT",  min: 1000,    max: 20000,      dec: 2 },
    { asset: "USDC",  min: 1000,    max: 20000,      dec: 2 },
    { asset: "TUSD",  min: 1000,    max: 10000,      dec: 2 },
    { asset: "FDUSD", min: 500,     max: 5000,       dec: 2 },
    { asset: "BUSD",  min: 500,     max: 10000,      dec: 2 },
    { asset: "DAI",   min: 500,     max: 10000,      dec: 2 },
    { asset: "USDD",  min: 200,     max: 3000,       dec: 2 },
    // ── L1 / Major chains ────────────────────────────────────────────────────
    { asset: "BTC",   min: 0.01,    max: 1.0,        dec: 8 },
    { asset: "ETH",   min: 0.5,     max: 10,         dec: 6 },
    { asset: "BSV",   min: 10,      max: 300,        dec: 4 },
    { asset: "BNB",   min: 1,       max: 30,         dec: 4 },
    { asset: "SOL",   min: 5,       max: 100,        dec: 4 },
    { asset: "XRP",   min: 100,     max: 5000,       dec: 2 },
    { asset: "ADA",   min: 100,     max: 5000,       dec: 2 },
    { asset: "DOGE",  min: 500,     max: 20000,      dec: 2 },
    { asset: "TRX",   min: 500,     max: 10000,      dec: 2 },
    { asset: "TON",   min: 5,       max: 200,        dec: 4 },
    { asset: "MATIC", min: 100,     max: 3000,       dec: 2 },
    { asset: "AVAX",  min: 5,       max: 100,        dec: 4 },
    { asset: "BCH",   min: 0.5,     max: 20,         dec: 6 },
    { asset: "LTC",   min: 0.5,     max: 20,         dec: 6 },
    { asset: "DOT",   min: 10,      max: 300,        dec: 4 },
    { asset: "ATOM",  min: 5,       max: 150,        dec: 4 },
    { asset: "NEAR",  min: 10,      max: 400,        dec: 4 },
    { asset: "FTM",   min: 100,     max: 5000,       dec: 2 },
    { asset: "ALGO",  min: 100,     max: 5000,       dec: 2 },
    { asset: "XLM",   min: 100,     max: 5000,       dec: 2 },
    { asset: "HBAR",  min: 200,     max: 10000,      dec: 2 },
    { asset: "ETC",   min: 1,       max: 30,         dec: 4 },
    { asset: "XMR",   min: 0.1,     max: 5,          dec: 6 },
    { asset: "EGLD",  min: 0.5,     max: 20,         dec: 4 },
    { asset: "ZEC",   min: 0.5,     max: 20,         dec: 4 },
    { asset: "DASH",  min: 0.5,     max: 20,         dec: 4 },
    { asset: "EOS",   min: 20,      max: 500,        dec: 2 },
    { asset: "THETA", min: 20,      max: 500,        dec: 2 },
    { asset: "VET",   min: 1000,    max: 50000,      dec: 0 },
    { asset: "ICP",   min: 10,      max: 300,        dec: 4 },
    { asset: "SEI",   min: 50,      max: 2000,       dec: 2 },
    { asset: "KAS",   min: 1000,    max: 30000,      dec: 0 },
    { asset: "STX",   min: 50,      max: 1500,       dec: 2 },
    { asset: "ROSE",  min: 100,     max: 5000,       dec: 2 },
    { asset: "ONE",   min: 100,     max: 5000,       dec: 2 },
    // ── L2 / EVM chains ──────────────────────────────────────────────────────
    { asset: "ARB",   min: 50,      max: 2000,       dec: 4 },
    { asset: "OP",    min: 20,      max: 500,        dec: 4 },
    { asset: "SUI",   min: 50,      max: 2000,       dec: 4 },
    { asset: "APT",   min: 5,       max: 150,        dec: 4 },
    { asset: "IMX",   min: 20,      max: 500,        dec: 4 },
    { asset: "STRK",  min: 20,      max: 500,        dec: 4 },
    { asset: "ZK",    min: 100,     max: 3000,       dec: 2 },
    { asset: "METIS", min: 1,       max: 30,         dec: 4 },
    // ── DeFi blue chips ──────────────────────────────────────────────────────
    { asset: "LINK",  min: 10,      max: 500,        dec: 4 },
    { asset: "UNI",   min: 10,      max: 500,        dec: 4 },
    { asset: "AAVE",  min: 1,       max: 50,         dec: 4 },
    { asset: "MKR",   min: 0.01,    max: 0.5,        dec: 6 },
    { asset: "CRV",   min: 50,      max: 2000,       dec: 2 },
    { asset: "SUSHI", min: 20,      max: 500,        dec: 2 },
    { asset: "COMP",  min: 0.5,     max: 20,         dec: 4 },
    { asset: "GRT",   min: 100,     max: 5000,       dec: 2 },
    { asset: "SNX",   min: 20,      max: 500,        dec: 2 },
    { asset: "YFI",   min: 0.001,   max: 0.05,       dec: 8 },
    { asset: "LDO",   min: 20,      max: 500,        dec: 4 },
    { asset: "GMX",   min: 1,       max: 30,         dec: 4 },
    { asset: "DYDX",  min: 10,      max: 300,        dec: 4 },
    { asset: "RUNE",  min: 10,      max: 300,        dec: 4 },
    { asset: "INJ",   min: 1,       max: 50,         dec: 4 },
    { asset: "RNDR",  min: 5,       max: 150,        dec: 4 },
    { asset: "FET",   min: 20,      max: 500,        dec: 4 },
    { asset: "TAO",   min: 0.01,    max: 0.5,        dec: 6 },
    { asset: "WLD",   min: 5,       max: 200,        dec: 4 },
    { asset: "EIGEN", min: 10,      max: 300,        dec: 4 },
    { asset: "TIA",   min: 5,       max: 150,        dec: 4 },
    { asset: "PENDLE",min: 10,      max: 300,        dec: 4 },
    { asset: "ENS",   min: 5,       max: 100,        dec: 4 },
    // ── Gaming / NFT / Metaverse ─────────────────────────────────────────────
    { asset: "AXS",   min: 5,       max: 200,        dec: 4 },
    { asset: "SAND",  min: 50,      max: 2000,       dec: 2 },
    { asset: "MANA",  min: 50,      max: 2000,       dec: 2 },
    { asset: "GALA",  min: 100,     max: 5000,       dec: 2 },
    { asset: "ILV",   min: 0.5,     max: 20,         dec: 4 },
    { asset: "FIL",   min: 5,       max: 150,        dec: 4 },
    // ── Meme coins ────────────────────────────────────────────────────────────
    { asset: "PEPE",  min: 10000000, max: 500000000, dec: 0 },
    { asset: "SHIB",  min: 500000,  max: 20000000,   dec: 0 },
    { asset: "BONK",  min: 1000000, max: 50000000,   dec: 0 },
    { asset: "FLOKI", min: 100000,  max: 5000000,    dec: 0 },
    { asset: "WIF",   min: 10,      max: 500,        dec: 4 },
    { asset: "POPCAT",min: 50,      max: 2000,       dec: 2 },
    { asset: "NOT",   min: 100,     max: 5000,       dec: 2 },
    { asset: "DOGS",  min: 1000,    max: 50000,      dec: 0 },
    { asset: "NEIRO", min: 100,     max: 5000,       dec: 2 },
    { asset: "TURBO", min: 100,     max: 5000,       dec: 2 },
    { asset: "CATI",  min: 50,      max: 2000,       dec: 2 },
    { asset: "HMSTR", min: 100,     max: 5000,       dec: 2 },
    // ── Tron ecosystem ───────────────────────────────────────────────────────
    { asset: "BTT",   min: 1000000, max: 100000000,  dec: 0 },
    { asset: "WIN",   min: 10000,   max: 500000,     dec: 0 },
    { asset: "JST",   min: 1000,    max: 30000,      dec: 0 },
    // ── Other notable coins ──────────────────────────────────────────────────
    { asset: "CAKE",  min: 10,      max: 300,        dec: 4 },
    { asset: "ORDI",  min: 1,       max: 30,         dec: 4 },
  ];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < SEED_ASSETS.length; i++) {
      const a = SEED_ASSETS[i]!;
      const amount = between(walletAddress, i * 3, a.min, a.max).toFixed(a.dec);
      // Record `seeded` amount so the withdrawal layer can block platform funds.
      // Users may trade with seeded balance but may NOT withdraw it — only admin can.
      await client.query(
        `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, seeded, updated_at)
         VALUES ($1, $2, $3, '0', $3, now())
         ON CONFLICT (wallet_address, asset_symbol) DO NOTHING`,
        [walletAddress, a.asset, amount],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err }, "seedInitialBalances failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Ensure a specific asset has at least `minAmount` available ────────────────
// Called before locking for an order when the user's balance is missing or
// insufficient for that asset.  Credits a seed amount so any pair can be traded.

const ASSET_SEED_AMOUNTS: Record<string, { amount: string }> = {
  // Stablecoins
  USDT: { amount: "5000" }, USDC: { amount: "5000" }, BUSD: { amount: "5000" },
  DAI:  { amount: "5000" }, TUSD: { amount: "5000" }, FDUSD: { amount: "2000" },
  USDD: { amount: "2000" },
  // Major L1s
  BTC:   { amount: "0.5" },    ETH:   { amount: "5" },      BSV:   { amount: "100" },
  BNB:   { amount: "15" },     SOL:   { amount: "50" },     XRP:   { amount: "2000" },
  ADA:   { amount: "2000" },   DOGE:  { amount: "5000" },   TRX:   { amount: "2000" },
  TON:   { amount: "50" },     MATIC: { amount: "1000" },   AVAX:  { amount: "50" },
  BCH:   { amount: "10" },     LTC:   { amount: "10" },     DOT:   { amount: "100" },
  ATOM:  { amount: "50" },     NEAR:  { amount: "100" },    FTM:   { amount: "1000" },
  ALGO:  { amount: "1000" },   XLM:   { amount: "1000" },   HBAR:  { amount: "2000" },
  ETC:   { amount: "10" },     XMR:   { amount: "1" },      EGLD:  { amount: "5" },
  ZEC:   { amount: "5" },      DASH:  { amount: "5" },      EOS:   { amount: "100" },
  THETA: { amount: "100" },    VET:   { amount: "10000" },  ICP:   { amount: "100" },
  SEI:   { amount: "500" },    KAS:   { amount: "5000" },   STX:   { amount: "200" },
  ROSE:  { amount: "500" },    ONE:   { amount: "500" },
  // L2 / EVM
  ARB:   { amount: "200" },    OP:    { amount: "100" },    SUI:   { amount: "200" },
  APT:   { amount: "50" },     IMX:   { amount: "100" },    STRK:  { amount: "100" },
  ZK:    { amount: "500" },    METIS: { amount: "5" },
  // DeFi
  LINK:  { amount: "200" },    UNI:   { amount: "200" },    AAVE:  { amount: "20" },
  MKR:   { amount: "0.1" },    CRV:   { amount: "500" },    SUSHI: { amount: "100" },
  COMP:  { amount: "5" },      GRT:   { amount: "1000" },   SNX:   { amount: "100" },
  YFI:   { amount: "0.01" },   LDO:   { amount: "100" },    GMX:   { amount: "5" },
  DYDX:  { amount: "100" },    RUNE:  { amount: "100" },    INJ:   { amount: "20" },
  RNDR:  { amount: "50" },     FET:   { amount: "100" },    TAO:   { amount: "0.1" },
  WLD:   { amount: "50" },     EIGEN: { amount: "100" },    TIA:   { amount: "50" },
  PENDLE:{ amount: "100" },    ENS:   { amount: "20" },
  // Gaming / NFT
  AXS:   { amount: "50" },     SAND:  { amount: "500" },    MANA:  { amount: "500" },
  GALA:  { amount: "1000" },   ILV:   { amount: "5" },      FIL:   { amount: "50" },
  // Meme coins
  PEPE:  { amount: "50000000" }, SHIB: { amount: "5000000" }, BONK: { amount: "5000000" },
  FLOKI: { amount: "500000" }, WIF:   { amount: "100" },    POPCAT:{ amount: "200" },
  NOT:   { amount: "1000" },   DOGS:  { amount: "10000" },  NEIRO: { amount: "500" },
  TURBO: { amount: "500" },    CATI:  { amount: "200" },    HMSTR: { amount: "500" },
  // Tron ecosystem
  BTT:   { amount: "10000000" }, WIN:  { amount: "100000" }, JST:  { amount: "5000" },
  // Others
  CAKE:  { amount: "100" },    ORDI:  { amount: "5" },
};

export async function ensureSeedForAsset(
  walletAddress: string,
  asset:         string,
  neededAmount:  string,
): Promise<void> {
  assertSeedBalancesAllowed("ensureSeedForAsset");
  assertLedgerIdentityAllowed(walletAddress);
  walletAddress = normalizeLedgerAddress(walletAddress);
  let neededRaw: bigint;
  try {
    neededRaw = parseUnits(neededAmount, 18);
  } catch {
    throw new Error(`Invalid neededAmount: ${neededAmount}`);
  }
  if (neededRaw <= 0n) return;
  // Run inside a transaction with a row lock so two concurrent callers
  // cannot both read the same balance and both decide to seed.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Upsert so the row always exists before we lock it
    await client.query(
      `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
       VALUES ($1, $2, '0', '0', now())
       ON CONFLICT (wallet_address, asset_symbol) DO NOTHING`,
      [walletAddress, asset],
    );

    const { rows } = await client.query<{ available: string }>(
      `SELECT available FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = $2
       FOR UPDATE`,
      [walletAddress, asset],
    );
    const currentStr = rows[0]?.available ?? "0";
    let currentRaw: bigint;
    try {
      currentRaw = parseUnits(currentStr, 18);
    } catch {
      currentRaw = 0n;
    }
    if (currentRaw >= neededRaw) {
      await client.query("ROLLBACK");
      return;  // already sufficient — no seeding required
    }

    // Credit the difference (or a default seed amount, whichever is larger)
    const defaultSeedStr = ASSET_SEED_AMOUNTS[asset]?.amount ?? "1000";
    const defaultSeedRaw = parseUnits(defaultSeedStr, 18);
    const halfDefault = defaultSeedRaw / 2n;
    const creditRaw = neededRaw - currentRaw + halfDefault > defaultSeedRaw
      ? neededRaw - currentRaw + halfDefault
      : defaultSeedRaw;
    const credit = formatUnits(creditRaw, 18);
    await client.query(
      `UPDATE user_balances
       SET available = available + $1, updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [credit, walletAddress, asset],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, walletAddress, asset }, "ensureSeedForAsset failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Credit (direct add to available — e.g. on deposit) ──────────────────────

export async function creditAvailable(
  walletAddress: string,
  asset:         string,
  amount:        string,
  opts:          LedgerSystemOpts = {},
): Promise<void> {
  assertLedgerIdentityAllowed(walletAddress, opts);
  const canonicalAddress = normalizeLedgerAddress(walletAddress);
  const exactAmount = normalizeLedgerAmount(amount);
  await pool.query(
    `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
     VALUES ($1, $2, $3, '0', now())
     ON CONFLICT (wallet_address, asset_symbol)
     DO UPDATE SET available = user_balances.available + $3, updated_at = now()`,
    [canonicalAddress, asset, exactAmount],
  );
}

// ── Debit available balance (burn / admin deduction) ──────────────────────────

export async function debitAvailable(
  walletAddress: string,
  asset:         string,
  amount:        string,
  opts:          LedgerSystemOpts = {},
): Promise<void> {
  assertLedgerIdentityAllowed(walletAddress, opts);
  amount = normalizeLedgerAmount(amount);
  walletAddress = normalizeLedgerAddress(walletAddress);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ available: string }>(
      `SELECT available FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = $2
       FOR UPDATE`,
      [walletAddress, asset],
    );
    const row = rows[0];
    if (!row || lt(row.available, amount)) {
      throw new Error(`INSUFFICIENT_FUNDS:${asset}:have ${row?.available ?? "0"}:need ${amount}`);
    }
    await client.query(
      `UPDATE user_balances
       SET available  = available - $1,
           updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [amount, walletAddress, asset],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, walletAddress, asset, amount }, "debitAvailable failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Lock funds for an order (available → locked) ──────────────────────────────

export async function lockForOrder(params: {
  walletAddress: string;
  asset:         string;
  amount:        string;
}): Promise<void> {
  assertLedgerIdentityAllowed(params.walletAddress);
  params = { ...params, walletAddress: normalizeLedgerAddress(params.walletAddress) };
  parseUnits(params.amount, 18);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await ensureBalance(client, params.walletAddress, params.asset);

    const { rows } = await client.query<{ available: string }>(
      `SELECT available FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = $2
       FOR UPDATE`,
      [params.walletAddress, params.asset],
    );

    const row = rows[0];
    if (!row || lt(row.available, params.amount)) {
      throw new Error(`INSUFFICIENT_FUNDS:${params.asset}:have ${row?.available ?? "0"}:need ${params.amount}`);
    }

    await client.query(
      `UPDATE user_balances
       SET available  = available - $1,
           locked     = locked + $1,
           updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [params.amount, params.walletAddress, params.asset],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, params }, "lockForOrder failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Unlock funds (locked → available — e.g. on order cancel) ─────────────────

export async function unlockFunds(params: {
  walletAddress: string;
  asset:         string;
  amount:        string;
}): Promise<void> {
  assertLedgerIdentityAllowed(params.walletAddress);
  params = { ...params, walletAddress: normalizeLedgerAddress(params.walletAddress) };
  return _unlockFundsImpl(params);
}

async function _unlockFundsImpl(params: {
  walletAddress: string;
  asset:         string;
  amount:        string;
}): Promise<void> {
  // Lock the row, read its current locked value, then move the smaller of
  // (requested, locked) from locked → available in a single statement inside
  // an explicit transaction. This prevents the previous bug where two separate
  // UPDATEs could leave funds stranded if anything failed between them.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ locked: string }>(
      `SELECT locked FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = $2 FOR UPDATE`,
      [params.walletAddress, params.asset],
    );
    if (rows.length === 0) {
      await client.query("COMMIT");
      return;
    }
    const lockedRaw = parseUnits(rows[0]!.locked, 18);
    const requestedRaw = parseUnits(params.amount, 18);
    const moveAmountRaw = lockedRaw < requestedRaw ? lockedRaw : requestedRaw;
    if (moveAmountRaw > 0n) {
      await client.query(
        `UPDATE user_balances
         SET locked     = locked - $1,
             available  = available + $1,
             updated_at = now()
         WHERE wallet_address = $2 AND asset_symbol = $3`,
        [formatUnits(moveAmountRaw, 18), params.walletAddress, params.asset],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, params }, "_unlockFundsImpl failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Settle a matched trade (locked → available for both parties) ──────────────

// All settlement arithmetic runs on `bigint` in 18-decimal smallest units
// (parseUnits / mulDiv), so there is no floating-point tolerance to apply:
// a locked balance either covers the fill exactly or the settlement is refused.

export async function settleTrade(params: {
  buyerAddress:  string;
  sellerAddress: string;
  baseAsset:     string;
  quoteAsset:    string;
  amount:        string;   // base amount filled
  price:         string;   // fill price
  feePct?:       number;   // fraction e.g. 0.001 = 0.1%
  /** True when the seller is the synthetic liquidity bot.
   *  The bot inserts orders without pre-locking funds in user_balances, so the
   *  standard locked-balance assertion and debit are skipped for its side.
   *  The buyer's locked quote is still strictly validated and debited. */
  isBotSeller?:  boolean;
  /** True when the buyer is the synthetic liquidity bot (user places a sell that
   *  matches the bot's buy order). Same reasoning as isBotSeller: the bot has
   *  no pre-locked quote in user_balances, so skip the buyer assertion and debit. */
  isBotBuyer?:   boolean;
}): Promise<void> {
  const buyerAddress  = normalizeLedgerAddress(params.buyerAddress);
  const sellerAddress = normalizeLedgerAddress(params.sellerAddress);
  // Reserved rows may settle only as the synthetic liquidity bot (seeded
  // credit, no locked debit). Any other reserved/format-invalid party —
  // including a caller merely claiming isBot* for treasury/arb — refuses.
  const BOT = "BOT_LIQUIDITY_ENGINE";
  assertLedgerIdentityAllowed(buyerAddress, { allowReservedSystemIdentity: params.isBotBuyer === true && buyerAddress === BOT });
  assertLedgerIdentityAllowed(sellerAddress, { allowReservedSystemIdentity: params.isBotSeller === true && sellerAddress === BOT });
  if ((params.isBotBuyer && buyerAddress !== BOT) || (params.isBotSeller && sellerAddress !== BOT)) {
    throw new Error("RESERVED_LEDGER_IDENTITY: bot settlement flag does not match bot identity");
  }
  const { baseAsset, quoteAsset, amount, price, feePct = 0.001, isBotSeller = false, isBotBuyer = false } = params;
  
  // Validate and calculate in exact 18-decimal smallest units.
  const amountRaw = parseUnits(amount, 18);
  const priceRaw = parseUnits(price, 18);
  if (amountRaw <= 0n || priceRaw <= 0n) {
    throw new Error(`Invalid trade params: amount=${amount}, price=${price}`);
  }

  const feeFractionRaw = parseUnits(feePct.toString(), 18);
  const unit = pow10(18);

  // Buyer debit is conservative (ceil); seller fee is floor so netQuote + fee == cost.
  const costRaw = mulDiv(amountRaw, priceRaw, unit, "ceil");
  const buyFeeRaw = mulDiv(amountRaw, feeFractionRaw, unit, "ceil");
  const sellFeeRaw = mulDiv(costRaw, feeFractionRaw, unit, "floor");
  const netBaseRaw = amountRaw - buyFeeRaw;
  const netQuoteRaw = costRaw - sellFeeRaw;

  const cost = formatUnits(costRaw, 18);
  const netBase = formatUnits(netBaseRaw, 18);
  const netQuote = formatUnits(netQuoteRaw, 18);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Lock all four rows at once (ORDER BY to prevent deadlocks) and read
    // current locked balances so we can assert sufficiency before crediting.
    const { rows: lockedRows } = await client.query<{
      wallet_address: string;
      asset_symbol:   string;
      locked:         string;
    }>(
      `SELECT wallet_address, asset_symbol, locked FROM user_balances
       WHERE (wallet_address = $1 OR wallet_address = $2)
         AND asset_symbol IN ($3, $4)
       ORDER BY wallet_address, asset_symbol
       FOR UPDATE`,
      [buyerAddress, sellerAddress, baseAsset, quoteAsset],
    );

    // Helper: find the locked value for a specific (wallet, asset) pair
    const lockedOf = (addr: string, asset: string): bigint => {
      const row = lockedRows.find(
        r => r.wallet_address === addr && r.asset_symbol === asset,
      );
      return parseUnits(row?.locked ?? "0", 18);
    };

    // Strict invariant: locked funds must cover the settlement amounts.
    // GREATEST(locked - x, 0) is explicitly prohibited here — it silently
    // creates ledger value from nothing when locked < debit amount.
    // No epsilon: every amount below is an exact 18-decimal bigint.

    if (!isBotBuyer) {
      const buyerLockedQuote = lockedOf(buyerAddress, quoteAsset);
      if (buyerLockedQuote < costRaw) {
        throw new Error(
          `SETTLEMENT_INSUFFICIENT_LOCK: buyer ${buyerAddress} has ` +
          `${formatUnits(buyerLockedQuote, 18)} locked ${quoteAsset}, need ${cost}`,
        );
      }
    }

    if (!isBotSeller) {
      const sellerLockedBase = lockedOf(sellerAddress, baseAsset);
      if (sellerLockedBase < amountRaw) {
        throw new Error(
          `SETTLEMENT_INSUFFICIENT_LOCK: seller ${sellerAddress} has ` +
          `${formatUnits(sellerLockedBase, 18)} locked ${baseAsset}, need ${amount}`,
        );
      }
    }

    // ── Credits ─────────────────────────────────────────────────────────────
    // A credit to the synthetic-liquidity bot is platform-owned value, not a
    // transfer from a funded counterparty (the bot has no locked funds), so it
    // is booked as `seeded`: usable for market making, but blocked from
    // withdrawal — withdrawals.ts subtracts `seeded` from `available`.
    // User credits are real transfers and stay withdrawable.
    const credit = async (
      ownerAddress: string,
      asset:        string,
      amount:       string,
      seeded:       boolean,
    ): Promise<void> => {
      if (seeded) {
        await client.query(
          `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, seeded, updated_at)
           VALUES ($1, $2, '0', '0', $3, now())
           ON CONFLICT (wallet_address, asset_symbol)
           DO UPDATE SET seeded     = COALESCE(user_balances.seeded, 0) + $3,
                         updated_at = now()`,
          [ownerAddress, asset, amount],
        );
        return;
      }
      await client.query(
        `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
         VALUES ($1, $2, $3, '0', now())
         ON CONFLICT (wallet_address, asset_symbol)
         DO UPDATE SET available = user_balances.available + $3, updated_at = now()`,
        [ownerAddress, asset, amount],
      );
    };

    // Buyer: deduct only the fill cost from locked (not the entire locked balance).
    // Any over-locked amount (price improvement on a limit order) stays locked
    // until the order is fully filled or cancelled — the cancel handler returns
    // any remaining locked balance via unlockFunds().
    // For the bot as buyer (isBotBuyer), skip the locked debit — the bot has no
    // pre-locked quote in user_balances (symmetric to isBotSeller handling).
    if (!isBotBuyer) {
      await client.query(
        `UPDATE user_balances
         SET locked     = locked - $1::numeric,
             updated_at = now()
         WHERE wallet_address = $2 AND asset_symbol = $3`,
        [cost, buyerAddress, quoteAsset],
      );
    }
    // Credit the buyer with the received base asset.
    await credit(buyerAddress, baseAsset, netBase, isBotBuyer);

    // Seller: locked_base -= amount, available_quote += netQuote
    // For the bot (isBotSeller), there is no pre-locked base — skip the locked
    // debit. Its quote credit is booked as `seeded`: the bot is the platform's
    // own liquidity provider, so its proceeds are platform funds.
    if (!isBotSeller) {
      await client.query(
        `UPDATE user_balances
         SET locked     = locked - $1,
             updated_at = now()
         WHERE wallet_address = $2 AND asset_symbol = $3`,
        [amount, sellerAddress, baseAsset],
      );
    }
    await credit(sellerAddress, quoteAsset, netQuote, isBotSeller);

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, params }, "settleTrade failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Settle a swap (AMM — direct debit/credit) ─────────────────────────────────

export async function settleSwap(params: {
  walletAddress: string;
  assetIn:       string;
  assetOut:      string;
  amountIn:      string;
  amountOut:     string;
  /**
   * REQUIRED. The output the user was quoted and accepted for this swap.
   * The ledger debits `amountIn` and credits `amountOut` in one transaction, so
   * this is the only place that can refuse an output that does not match the
   * quote: a routing bug, a stale oracle rate or a caller that skipped the
   * minimum-output check can no longer mint value through the ledger.
   */
  minAmountOut:  string;
  /**
   * The gross output the route computed before its fee. When supplied, the
   * credited `amountOut` may never exceed it — no caller can credit more than
   * the rate it actually applied.
   */
  maxAmountOut?: string;
}): Promise<void> {
  // Exact 18-decimal validation — no float parsing on this money path.
  const amtInRaw  = parseUnits(params.amountIn, 18);
  const amtOutRaw = parseUnits(params.amountOut, 18);
  if (amtInRaw <= 0n) {
    throw new Error(`Invalid swap input: in=${params.amountIn}`);
  }
  if (amtOutRaw <= 0n) {
    throw new Error(`Invalid swap output: out=${params.amountOut}`);
  }
  if (params.minAmountOut == null || params.minAmountOut === "") {
    throw new Error(`SLIPPAGE_BOUND_REQUIRED:${params.amountOut}`);
  }
  const minOutRaw = parseUnits(params.minAmountOut, 18);
  if (minOutRaw <= 0n) {
    throw new Error(`SLIPPAGE_BOUND_REQUIRED:${params.minAmountOut}`);
  }
  if (amtOutRaw < minOutRaw) {
    throw new Error(
      `SLIPPAGE_EXCEEDED:${formatUnits(amtOutRaw, 18)}:${formatUnits(minOutRaw, 18)}`,
    );
  }
  if (params.maxAmountOut != null && params.maxAmountOut !== "") {
    const maxOutRaw = parseUnits(params.maxAmountOut, 18);
    if (amtOutRaw > maxOutRaw) {
      throw new Error(
        `SWAP_OUTPUT_ABOVE_QUOTE:${formatUnits(amtOutRaw, 18)}:${formatUnits(maxOutRaw, 18)}`,
      );
    }
  }

  assertLedgerIdentityAllowed(params.walletAddress);
  const walletAddress = normalizeLedgerAddress(params.walletAddress);
  const { assetIn, assetOut } = params;
  // Canonical 18-decimal strings for the SQL writes.
  const amountIn  = formatUnits(amtInRaw, 18);
  const amountOut = formatUnits(amtOutRaw, 18);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await ensureBalance(client, walletAddress, assetIn);

    const { rows } = await client.query<{ available: string }>(
      `SELECT available FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = $2
       FOR UPDATE`,
      [walletAddress, assetIn],
    );

    const row = rows[0];
    if (!row || lt(row.available, amountIn)) {
      throw new Error(`INSUFFICIENT_FUNDS:${assetIn}:have ${row?.available ?? "0"}:need ${amountIn}`);
    }

    await client.query(
      `UPDATE user_balances
       SET available  = available - $1,
           updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [amountIn, walletAddress, assetIn],
    );

    await client.query(
      `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
       VALUES ($1, $2, $3, '0', now())
       ON CONFLICT (wallet_address, asset_symbol)
       DO UPDATE SET available = user_balances.available + $3, updated_at = now()`,
      [walletAddress, assetOut, amountOut],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, params }, "settleSwap failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Add liquidity ─────────────────────────────────────────────────────────

export async function addLiquidity(params: {
  walletAddress: string;
  poolId:        string;
  assetA:        string;
  assetB:        string;
  amountA:       string;
  amountB:       string;
}): Promise<{ lpTokens: string; positionId: number }> {
  assertLedgerIdentityAllowed(params.walletAddress);
  const walletAddress = normalizeLedgerAddress(params.walletAddress);
  const poolId = typeof params.poolId === "string" ? params.poolId.trim() : "";
  const assetA = typeof params.assetA === "string" ? params.assetA.trim().toUpperCase() : "";
  const assetB = typeof params.assetB === "string" ? params.assetB.trim().toUpperCase() : "";
  const amountA = normalizeLiquidityAmount(params.amountA, "amountA");
  const amountB = normalizeLiquidityAmount(params.amountB, "amountB");
  if (!poolId) throw new Error("poolId is required");
  if (!assetA || !assetB) throw new Error("Both liquidity assets are required");
  if (assetA === assetB) throw new Error("Liquidity assets must differ");

  const amountARaw = parseUnits(amountA, LEDGER_DECIMALS);
  const amountBRaw = parseUnits(amountB, LEDGER_DECIMALS);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await ensureBalance(client, walletAddress, assetA);
    await ensureBalance(client, walletAddress, assetB);

    // Lock both rows in a single query ordered by asset_symbol to prevent deadlocks.
    await client.query(
      `SELECT asset_symbol FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = ANY(ARRAY[$2, $3]::text[])
       ORDER BY asset_symbol
       FOR UPDATE`,
      [walletAddress, assetA, assetB],
    );

    const { rows: rowsA } = await client.query<{ available: string }>(
      `SELECT available FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = $2`,
      [walletAddress, assetA],
    );
    const { rows: rowsB } = await client.query<{ available: string }>(
      `SELECT available FROM user_balances
       WHERE wallet_address = $1 AND asset_symbol = $2`,
      [walletAddress, assetB],
    );

    if (!rowsA[0] || lt(rowsA[0].available, amountA)) throw new Error(`INSUFFICIENT_FUNDS:${assetA}`);
    if (!rowsB[0] || lt(rowsB[0].available, amountB)) throw new Error(`INSUFFICIENT_FUNDS:${assetB}`);

    await client.query(
      `UPDATE user_balances
       SET available = available - $1, updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [amountA, walletAddress, assetA],
    );
    await client.query(
      `UPDATE user_balances
       SET available = available - $1, updated_at = now()
       WHERE wallet_address = $2 AND asset_symbol = $3`,
      [amountB, walletAddress, assetB],
    );

    // LP tokens use the geometric mean in exact 18-decimal integer units.
    const lpTokens = formatUnits(integerSqrt(amountARaw * amountBRaw), LEDGER_DECIMALS);

    const { rows: posRows } = await client.query<{ id: number }>(
      `INSERT INTO liquidity_positions
         (wallet_address, pool_id, asset_a, asset_b, amount_a, amount_b, lp_tokens, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', now())
       RETURNING id`,
      [walletAddress, poolId, assetA, assetB, amountA, amountB, lpTokens],
    );

    await client.query("COMMIT");
    return { lpTokens, positionId: posRows[0]!.id };
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, params }, "addLiquidity failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Remove liquidity ────────────────────────────────────────────────────────

export async function removeLiquidity(params: {
  walletAddress: string;
  positionId:    number;
}): Promise<{ assetA: string; assetB: string; amountA: string; amountB: string }> {
  assertLedgerIdentityAllowed(params.walletAddress);
  const walletAddress = normalizeLedgerAddress(params.walletAddress);
  const { positionId } = params;
  if (!Number.isSafeInteger(positionId) || positionId <= 0) {
    throw new Error("positionId must be a positive safe integer");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query<{
      id: number; pool_id: string; asset_a: string; asset_b: string;
      amount_a: string; amount_b: string; lp_tokens: string; status: string;
    }>(
      `SELECT * FROM liquidity_positions
       WHERE id = $1 AND wallet_address = $2 AND status = 'active'
       FOR UPDATE`,
      [positionId, walletAddress],
    );

    const pos = rows[0];
    if (!pos) throw new Error("POSITION_NOT_FOUND");
    const amountA = normalizeLedgerAmount(pos.amount_a, "stored amountA");
    const amountB = normalizeLedgerAmount(pos.amount_b, "stored amountB");

    await client.query(
      `UPDATE liquidity_positions SET status = 'removed', updated_at = now() WHERE id = $1`,
      [positionId],
    );

    // Return both assets to available
    await client.query(
      `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
       VALUES ($1, $2, $3, '0', now())
       ON CONFLICT (wallet_address, asset_symbol)
       DO UPDATE SET available = user_balances.available + $3, updated_at = now()`,
      [walletAddress, pos.asset_a, amountA],
    );
    await client.query(
      `INSERT INTO user_balances (wallet_address, asset_symbol, available, locked, updated_at)
       VALUES ($1, $2, $3, '0', now())
       ON CONFLICT (wallet_address, asset_symbol)
       DO UPDATE SET available = user_balances.available + $3, updated_at = now()`,
      [walletAddress, pos.asset_b, amountB],
    );

    await client.query("COMMIT");
    return { assetA: pos.asset_a, assetB: pos.asset_b, amountA, amountB };
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error({ err, params }, "removeLiquidity failed");
    throw err;
  } finally {
    client.release();
  }
}

// ── Get LP positions for a wallet ─────────────────────────────────────────────

export async function getLpPositions(walletAddress: string): Promise<LpPosition[]> {
  const { rows } = await pool.query<{
    id: number; pool_id: string; asset_a: string; asset_b: string;
    amount_a: string; amount_b: string; lp_tokens: string; status: string; created_at: Date;
  }>(
    `SELECT id, pool_id, asset_a, asset_b, amount_a, amount_b, lp_tokens, status, created_at
     FROM liquidity_positions
     WHERE wallet_address = $1
     ORDER BY created_at DESC`,
    [normalizeLedgerAddress(walletAddress)],
  );
  return rows.map(r => ({
    id:        r.id,
    poolId:    r.pool_id,
    assetA:    r.asset_a,
    assetB:    r.asset_b,
    amountA:   r.amount_a,
    amountB:   r.amount_b,
    lpTokens:  r.lp_tokens,
    status:    r.status,
    createdAt: r.created_at,
  }));
}
