import { db, pool, withDbRetry } from "@workspace/db";
import { futuresPositionsTable, marketsTable, fundingRatesTable, fundingPaymentsTable } from "@workspace/db/schema";
import { eq, and, desc, inArray } from "drizzle-orm";
import crypto from "node:crypto";
import { logger } from "./logger.js";
import { guardedInterval } from "./selfHealing.js";
import { liquidateFuturesPosition } from "./futuresSettlement.js";
import { isDbConnError } from "./dbErrors.js";

// Keep funding settlement off until independently verified; direct calls refused too.
import { FUTURES_SETTLEMENT_ACTIVE } from "./moneyPathState.mjs";
const INTEREST_RATE_PER_8H = 0.0001 / 8;       // 0.01% / 8 intervals = 0.00125% per interval
const MAX_FUNDING_RATE     = 0.0075;             // 0.75%
const MIN_FUNDING_RATE     = -0.0075;            // -0.75%
const MAINTENANCE_MARGIN   = 0.05;               // 5% of position value
const FUNDING_INTERVAL_MS  = 8 * 60 * 60 * 1000; // 8 hours in ms

const PERP_SYMBOLS = [
  "BSV/USDT", "BTC/USDT", "ETH/USDT", "SOL/USDT", "XRP/USDT",
  "BNB/USDT", "ADA/USDT", "DOGE/USDT", "DOT/USDT", "AVAX/USDT",
  "MATIC/USDT", "LINK/USDT", "ARB/USDT", "OP/USDT", "SUI/USDT",
  "INJ/USDT", "NEAR/USDT", "APT/USDT",
];

// Track the last settlement time per symbol (in-process, non-persistent)
const lastSettledAt: Record<string, number> = {};

export function calculateFundingRate(
  symbol: string,
  markPrice: number,
  indexPrice: number,
): number {
  if (indexPrice <= 0) return 0;
  const premium = (markPrice - indexPrice) / indexPrice;
  const rate    = premium / 8 + INTEREST_RATE_PER_8H;
  return Math.max(MIN_FUNDING_RATE, Math.min(MAX_FUNDING_RATE, rate));
}

/**
 * Deterministic claim-once settlement key: one funding payment per position
 * per 8-hour window, restart-safe. The funding_payments primary key is the
 * claim; margin is mutated only when the claim insert wins, in the same
 * transaction, so retries/restarts cannot double-charge.
 */
export function fundingSettlementKey(symbol: string, positionId: string, nowMs: number): string {
  const windowStart = Math.floor(nowMs / FUNDING_INTERVAL_MS) * FUNDING_INTERVAL_MS;
  return `funding:${symbol}:${windowStart}:${positionId}`;
}

export async function updateFundingRate(
  symbol: string,
  markPrice: number,
  indexPrice: number,
): Promise<void> {
  if (!FUTURES_SETTLEMENT_ACTIVE) {
    throw new Error("Futures funding settlement is paused; direct updateFundingRate calls are refused.");
  }
  const rate         = calculateFundingRate(symbol, markPrice, indexPrice);
  const premium      = indexPrice > 0 ? (markPrice - indexPrice) / indexPrice : 0;
  const nextFundingAt = new Date(Date.now() + FUNDING_INTERVAL_MS);

  await withDbRetry(() =>
    db.insert(fundingRatesTable).values({
      id:            crypto.randomUUID(),
      symbol,
      rate:          rate.toFixed(10),
      markPrice:     markPrice.toFixed(8),
      indexPrice:    indexPrice.toFixed(8),
      premium:       premium.toFixed(10),
      nextFundingAt,
    })
  );
}

export async function settleFundingPayments(symbol: string): Promise<void> {
  if (!FUTURES_SETTLEMENT_ACTIVE) {
    throw new Error("Futures funding settlement is paused; direct settleFundingPayments calls are refused.");
  }
  const [latestRate] = await withDbRetry(() =>
    db.select()
      .from(fundingRatesTable)
      .where(eq(fundingRatesTable.symbol, symbol))
      .orderBy(desc(fundingRatesTable.createdAt))
      .limit(1)
  );

  if (!latestRate) {
    logger.warn({ symbol }, "No funding rate found for symbol, skipping settlement");
    return;
  }

  const rate     = parseFloat(latestRate.rate);
  const markPrice = parseFloat(latestRate.markPrice);

  const positions = await withDbRetry(() =>
    db.select()
      .from(futuresPositionsTable)
      .where(
        and(
          eq(futuresPositionsTable.symbol, `${symbol}-PERP`),
          eq(futuresPositionsTable.status, "open"),
        ),
      )
  );

  if (positions.length === 0) return;

  // Acquire a pool client with retry — pool.connect() itself can timeout under load
  const client = await withDbRetry(() => pool.connect());
  try {
    await client.query("BEGIN");

    // One settlement window for the whole run (re-audit 13 N6): computing
    // Date.now() per position let a run straddling the 8h boundary claim
    // two windows, so the next run charged the same period again.
    const settlementNowMs = Date.now();

    for (const pos of positions) {
      // Re-check under lock: a position closed since selection must not
      // receive a phantom funding claim.
      const { rows: lockedRows } = await client.query(
        `SELECT status FROM futures_positions WHERE id = $1 FOR UPDATE`,
        [pos.id],
      );
      if (lockedRows[0]?.status !== "open") continue;
      const quantity      = parseFloat(pos.quantity);
      const posValue      = quantity * markPrice;
      const absPayment    = posValue * Math.abs(rate);

      // rate > 0: longs pay shorts; rate < 0: shorts pay longs
      const isLong        = pos.side === "long";
      const pays          = (rate > 0 && isLong) || (rate < 0 && !isLong);
      const payment       = pays ? absPayment : -absPayment; // positive = deducted from margin

      const direction: "paid" | "received" = pays ? "paid" : "received";

      // Claim-once: deterministic primary key per position per 8h window.
      // Only the winning claim mutates margin, in the same transaction.
      const claim = await client.query(
        `INSERT INTO funding_payments (id, wallet_address, position_id, symbol, funding_rate, position_size, payment, direction, settled_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          fundingSettlementKey(symbol, pos.id, settlementNowMs),
          pos.walletAddress,
          pos.id,
          symbol,
          rate.toFixed(10),
          posValue.toFixed(8),
          absPayment.toFixed(8),
          direction,
        ],
      );
      if (claim.rows.length === 0) continue; // already settled this window

      // Deduct from margin (or add for receiving side). If the position
      // closed under us, remove the claim instead of recording a phantom.
      const marginUpdate = await client.query(
        `UPDATE futures_positions
         SET margin       = margin - $1,
             funding_fee  = funding_fee + $2
         WHERE id = $3 AND status = 'open'`,
        [payment.toFixed(8), absPayment.toFixed(8), pos.id],
      );
      if (!marginUpdate.rowCount) {
        await client.query(`DELETE FROM funding_payments WHERE id = $1`,
          [fundingSettlementKey(symbol, pos.id, settlementNowMs)]);
        continue;
      }
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    if (isDbConnError(err)) {
      logger.warn({ symbol }, "Funding settlement: DB unavailable, skipping");
    } else {
      logger.error({ err, symbol }, "Funding settlement transaction failed");
    }
    throw err;
  } finally {
    client.release();
  }

  // Post-settlement: check for under-margined positions and liquidate
  const updatedPositions = await withDbRetry(() =>
    db.select()
      .from(futuresPositionsTable)
      .where(
        and(
          eq(futuresPositionsTable.symbol, `${symbol}-PERP`),
          eq(futuresPositionsTable.status, "open"),
        ),
      )
  );

  for (const pos of updatedPositions) {
    const margin         = parseFloat(pos.margin);
    const quantity       = parseFloat(pos.quantity);
    const maintenanceReq = quantity * markPrice * MAINTENANCE_MARGIN;

    if (margin < maintenanceReq) {
      logger.warn(
        { positionId: pos.id, walletAddress: pos.walletAddress, margin, maintenanceReq },
        "Position below maintenance margin after funding — triggering liquidation",
      );
      try {
        await liquidateFuturesPosition(pos.id, markPrice);
      } catch (err) {
        if (isDbConnError(err)) {
          logger.warn({ positionId: pos.id }, "Liquidation skipped: DB unavailable during funding settlement");
        } else {
          logger.error({ err, positionId: pos.id }, "Liquidation failed during funding settlement");
        }
      }
    }
  }
}

export function startFundingRateEngine(): void {
  if (!FUTURES_SETTLEMENT_ACTIVE) {
    logger.info("Funding rate engine is disabled until verified futures settlement is available.");
    return;
  }

  const TICK_INTERVAL_MS = 60_000; // 1 minute

  const run = async () => {
    // Only fetch the 18 PERP symbols we actually need — not all 36K markets rows.
    const markets = await withDbRetry(() =>
      db.select({ symbol: marketsTable.symbol, lastPrice: marketsTable.lastPrice })
        .from(marketsTable)
        .where(inArray(marketsTable.symbol, PERP_SYMBOLS))
    );
    const priceMap: Record<string, number> = {};
    for (const m of markets) {
      priceMap[m.symbol] = parseFloat(m.lastPrice) || 0;
    }

    const now = Date.now();

    for (const symbol of PERP_SYMBOLS) {
      const basePrice = priceMap[symbol] ?? 0;
      if (basePrice <= 0) continue;

      // Use last price as both mark and index (no artificial noise).
      // Math.random() noise was removed — it created an oracle manipulation surface
      // where small spot trades could be used to shift funding rates.
      const markPrice  = basePrice;
      const indexPrice = basePrice;

      try {
        await updateFundingRate(symbol, markPrice, indexPrice);
      } catch (err) {
        if (isDbConnError(err)) {
          logger.warn({ symbol }, "Funding rate update skipped: DB unavailable");
        } else {
          logger.error({ err, symbol }, "Failed to update funding rate");
        }
      }

      // Settle every 8h: check if it has been at least 8h since last settlement
      const lastSettled = lastSettledAt[symbol] ?? 0;
      if (now - lastSettled >= FUNDING_INTERVAL_MS) {
        lastSettledAt[symbol] = now;
        try {
          await settleFundingPayments(symbol);
          logger.info({ symbol }, "Funding payments settled");
        } catch (err) {
          if (isDbConnError(err)) {
            logger.warn({ symbol }, "Funding settlement skipped: DB unavailable");
          } else {
            logger.error({ err, symbol }, "Failed to settle funding payments");
          }
        }
      }
    }
  };

  // guardedInterval replaces raw setInterval — handles stuck ticks and backs off on failures
  guardedInterval("funding-rate-engine", run, TICK_INTERVAL_MS, {
    timeoutMs:      55_000,
    initialDelayMs: 0,
  });

  logger.info("Funding rate engine started");
}
