/**
 * Trade Engine — Single Golden Execution Path
 *
 * Every trade on OrahDEX flows through exactly this sequence:
 *   1. precheck  — instant off-chain order-input and balance validation
 *   2. build     — construct the exact on-chain call
 *   3. sign      — user signs in their wallet
 *   4. broadcast — send to chain / relayer
 *   5. confirm   — wait for finality, update UI
 *
 * Latency is tracked at every stage and stored for instrumentation.
 *
 * ── BSV UTXO Lifecycle (on-chain settlement) ────────────────────────────────
 *
 * For BSV-native (same-chain) trades:
 *   LOCK → MATCH → OP_RETURN audit → confirmed (v2 format: ORAH|v2|...)
 *
 * For cross-chain trades (EVM ↔ BSV):
 *   LOCK → MATCH → HTLC generation → P2SH output + OP_RETURN broadcast
 *       → Relayer detects secretHash on-chain
 *       → Relayer claims HTLC by revealing secret (Path A: OP_SHA256 verify)
 *       → OR user reclaims after locktimeBlocks via CLTV (Path B: refund)
 *
 * Settlement transaction output layout (cross-chain):
 *   Output 0: OP_RETURN — ORAH|v2|...|H:<secretHash>|P:<htlcAddress>
 *   Output 1: P2SH      — OP_HASH160 <scriptHash> OP_EQUAL  (HTLC lock)
 *   Output N: P2PKH      — change back to settlement wallet
 *
 * HTLC redeem script (locking logic):
 *   OP_IF
 *     OP_SHA256 <secretHash32> OP_EQUAL        ← Path A: relayer reveals secret
 *   OP_ELSE
 *     <locktimeBlocks> OP_CHECKLOCKTIMEVERIFY  ← Path B: user reclaims after ~24h
 *     OP_2DROP OP_1
 *   OP_ENDIF
 */

import { makeError, makeWarning, type TradeError, type TradeWarning } from "./tradeErrors";

const API_BASE = (import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "") + "/api";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface PrecheckParams {
  symbol:       string;
  side:         "buy" | "sell";
  type:         "limit" | "market" | "stop";
  amount:       number;
  price?:       number;
  availableBalance: number;
  currentPrice: number;
  balanceLoading?: boolean;
  /**
   * walletMode: true when the user has a non-custodial external EVM wallet
   * (MetaMask, WalletConnect, etc.). In wallet mode the DEX never holds the
   * user's funds — the server validates actual on-chain balance before
   * executing, so the client-side balance check is advisory only (warning,
   * never a hard block).
   */
  walletMode?: boolean;
}

export interface PrecheckResult {
  ok:       boolean;
  errors:   TradeError[];
  warnings: TradeWarning[];
  latencyMs:       number;
}

export interface PhaseTimings {
  precheck?:  number;
  build?:     number;
  sign?:      number;
  broadcast?: number;
  confirm?:   number;
  totalMs?:   number;
}

export interface TradeResult {
  success:      boolean;
  txid?:        string;
  explorerUrl?: string;
  matched?:     boolean;
  error?:       TradeError;
  timings:      PhaseTimings;
  /** BSV Core DEX v2 settlement metadata — populated when a fill occurs */
  settlement?: {
    /** "utxo_htlc" for cross-chain (EVM↔BSV), "op_return_audit" for same-chain */
    type:              string | null;
    /** True when buyer and seller are on different chains */
    crossChain:        boolean;
    /** P2SH address of the HTLC output (cross-chain only) */
    htlcAddress:       string | null;
    /** SHA-256 secret hash embedded in the HTLC redeem script */
    htlcSecretHash:    string | null;
    /** Absolute BSV block height after which the HTLC can be refunded */
    htlcLocktimeBlocks: number | null;
  } | null;
}

// ── Precheck ──────────────────────────────────────────────────────────────────
// Instant off-chain validation. No transaction is ever created here.
// This checks order input and balance only. It does not quote AMM or swap routes.

export async function precheck(params: PrecheckParams): Promise<PrecheckResult> {
  const t0 = performance.now();
  const errors:   TradeError[]   = [];
  const warnings: TradeWarning[] = [];

  const { symbol, side, type, amount, price, availableBalance, currentPrice } = params;

  const [base, quote = "USDT"] = symbol.split("/");

  // ── 1. Amount sanity ───────────────────────────────────────────────────────
  if (!amount || amount <= 0) {
    errors.push(makeError("AMOUNT_TOO_SMALL", "Amount must be greater than zero"));
    return { ok: false, errors, warnings, latencyMs: performance.now() - t0 };
  }

  const MIN_USD = 0.5;
  const orderValueUsd = side === "buy"
    ? (price ?? currentPrice) * amount
    : currentPrice * amount;

  if (orderValueUsd < MIN_USD) {
    errors.push(makeError("AMOUNT_TOO_SMALL", `Min order value is $${MIN_USD}`));
  }

  // ── 2. Price required for limit/stop ──────────────────────────────────────
  if ((type === "limit" || type === "stop") && (!price || price <= 0)) {
    errors.push(makeError("PRICE_REQUIRED"));
  }

  // ── 3. Balance check ──────────────────────────────────────────────────────
  // sell → need base asset; buy → need quote asset (in USD terms vs balances)
  const requiredBalance = side === "sell"
    ? amount
    : (price ?? currentPrice) > 0 ? (price ?? currentPrice) * amount : amount;

  if (availableBalance < requiredBalance * 0.9999) {
    if (params.walletMode) {
      // External EVM wallet (MetaMask / WalletConnect): the DEX does not hold
      // the user's funds. The server validates on-chain balance before executing.
      // Never hard-block here — surface a warning only so the user can still submit.
      warnings.push(makeWarning("BALANCE_LOADING"));
    } else if (params.balanceLoading) {
      // On-chain balance data is still being fetched — don't hard-block.
      warnings.push(makeWarning("BALANCE_LOADING"));
    } else {
      errors.push(makeError("INSUFFICIENT_BALANCE",
        `Need ${requiredBalance.toFixed(6)} ${side === "sell" ? base : quote}, have ${availableBalance.toFixed(6)}`));
    }
  }

  // ── 4. Large order warning ─────────────────────────────────────────────────
  if (orderValueUsd > 10_000) warnings.push(makeWarning("LARGE_ORDER"));

  return {
    ok:      errors.length === 0,
    errors,
    warnings,
    latencyMs: performance.now() - t0,
  };
}

// ── Latency tracker ────────────────────────────────────────────────────────────
// Lightweight in-tab timer. Results are POSTed to /api/metrics/trades at the
// end of each trade so the server can build aggregate latency + failure stats.

export class TradeTimer {
  private timings: PhaseTimings = {};
  private marks: Record<string, number> = {};
  private t0 = performance.now();

  mark(phase: keyof PhaseTimings) {
    this.marks[phase] = performance.now();
  }

  end(phase: keyof PhaseTimings) {
    const start = this.marks[phase];
    if (start !== undefined) {
      (this.timings as any)[phase] = Math.round(performance.now() - start);
    }
  }

  finish(): PhaseTimings {
    this.timings.totalMs = Math.round(performance.now() - this.t0);
    return { ...this.timings };
  }
}

// ── Report trade metrics to the server ────────────────────────────────────────
export async function reportTradeMetrics(params: {
  symbol:     string;
  side:       "buy" | "sell";
  network:    string;
  walletType: string;
  success:    boolean;
  errorCode?: string;
  timings:    PhaseTimings;
}) {
  try {
    navigator.sendBeacon(
      `${API_BASE}/metrics/trades`,
      JSON.stringify(params),
    );
  } catch {
    // silent — metrics are best-effort
  }
}

// ── Route reliability badge ────────────────────────────────────────────────────
// Badges are derived from server-side metrics returned by /api/metrics/trades.

export type ReliabilityBadge = "fast" | "reliable" | "slow" | "unstable" | null;

export function getBadge(avgMs?: number, failRate?: number): ReliabilityBadge {
  if (avgMs === undefined || failRate === undefined) return null;
  if (failRate > 0.15) return "unstable";
  if (avgMs > 30_000)  return "slow";
  if (failRate < 0.02 && avgMs < 5_000)  return "fast";
  if (failRate < 0.05 && avgMs < 15_000) return "reliable";
  return null;
}
