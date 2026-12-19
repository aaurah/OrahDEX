/**
 * Futures Profit Engine — OrahDEX
 *
 * Two independent income streams from futures markets:
 *
 *  1. FUNDING RATE INCOME  (runs every 8 hours)
 *     Real open positions pay funding fees to counterparties every 8 h.
 *     OrahDEX retains 10 % of every funding payment as platform income.
 *
 *  2. LIQUIDATION INCOME  (runs every 60 seconds)
 *     Positions whose mark-price crosses their liquidation price are closed
 *     and charged a 0.5 % liquidation fee that goes to the platform.
 */

import { pool, db, withDbRetry } from "@workspace/db";
import { futuresPositionsTable, marketsTable, platformSettingsTable } from "@workspace/db/schema";
import { eq, and, inArray } from "drizzle-orm";
import { logger } from "./logger.js";
import { guardedInterval, withRetry } from "./selfHealing.js";
import { liquidateFuturesPosition } from "./futuresSettlement.js";
import { isDbConnError } from "./dbErrors.js";
import { parseUnits, formatUnits, mulDiv, mulPriceQty, pow10 } from "./money.js";

// Keep background mutations off; direct cycle calls refused too.
import { FUTURES_SETTLEMENT_ACTIVE } from "./moneyPathState.mjs";
const PRICE_DECIMALS = 8;
const QTY_DECIMALS = 8;
const MONEY_DECIMALS = 18;

function toMoneyRaw(value: string | number): bigint {
  return parseUnits(String(value), MONEY_DECIMALS);
}
function toPriceRaw(value: string | number): bigint {
  return parseUnits(String(value), PRICE_DECIMALS);
}
function toQtyRaw(value: string | number): bigint {
  return parseUnits(String(value), QTY_DECIMALS);
}
function toFeeFractionRaw(value: string | number): bigint {
  return parseUnits(String(value), MONEY_DECIMALS);
}
function moneyUnit(): bigint {
  return pow10(MONEY_DECIMALS);
}
function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/* ── shared helpers ─────────────────────────────────────────────────────── */

async function getSetting(key: string): Promise<string | null> {
  try {
    const rows = await withDbRetry(() =>
      db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, key))
    );
    return rows[0]?.value ?? null;
  } catch { return null; }
}

async function setSetting(key: string, value: string) {
  await withDbRetry(() =>
    db.insert(platformSettingsTable)
      .values({ key, value })
      .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } })
  );
}

async function rebuildTotal() {
  const spreadRaw  = toMoneyRaw((await getSetting("bot_spread_profit"))      ?? "0");
  const fundingRaw = toMoneyRaw((await getSetting("bot_funding_profit"))     ?? "0");
  const liquidRaw  = toMoneyRaw((await getSetting("bot_liquidation_profit")) ?? "0");
  await setSetting("bot_cumulative_profit", formatUnits(spreadRaw + fundingRaw + liquidRaw, MONEY_DECIMALS));
}

/* ── per-symbol funding rates (annualised to 8-h period) ─────────────────── */
const FUNDING_MAP: Record<string, number> = {
  "BSV/USDT": 0.0001,  "BTC/USDT": 0.00015, "ETH/USDT": 0.00012,
  "SOL/USDT": 0.00008, "XRP/USDT": 0.00006, "BNB/USDT": 0.00010,
  "ADA/USDT": 0.00004, "AVAX/USDT":0.00009, "DOGE/USDT":0.00005,
  "DOT/USDT": 0.00007, "LINK/USDT":0.00011, "MATIC/USDT":0.00008,
};
const DEFAULT_FUNDING = 0.0001;
const PLATFORM_CUT    = 0.10;   // 10 % of funding flow retained by platform
const LIQUIDATION_FEE = 0.005;  // 0.5 % of margin on liquidation
const OI_TO_VOL_RATIO = 0.15;   // estimated open-interest / 24h-volume ratio

/* ══════════════════════════════════════════════════════════════════════════
   FUNDING RATE ENGINE — every 8 hours
   ══════════════════════════════════════════════════════════════════════════ */

async function runFundingCycle(): Promise<void> {
  // Hard-disabled duplicate (REAUDIT12): funding settlement has exactly one
  // canonical implementation — fundingRateEngine.settleFundingPayments with
  // deterministic claim-once keys. This profit-engine cycle previously
  // charged/credited the same positions independently, so flipping both
  // engines on would double-charge. It must never settle again; the stub
  // stays so any stale caller fails safe instead of charging.
  logger.warn("Futures profit engine funding cycle is permanently disabled; canonical funding settlement is fundingRateEngine.");
  return;
}

/* ══════════════════════════════════════════════════════════════════════════
   LIQUIDATION ENGINE — every 60 seconds
   ══════════════════════════════════════════════════════════════════════════ */

async function runLiquidationCycle(): Promise<void> {
  if (!FUTURES_SETTLEMENT_ACTIVE) return;
  try {
    // Exclude LE markets (36K rows) — only spot/perp prices needed for position mark-to-market.
    const markets   = await withDbRetry(() =>
      db.select({ symbol: marketsTable.symbol, lastPrice: marketsTable.lastPrice })
        .from(marketsTable)
        .where(inArray(marketsTable.type, ["spot", "futures"]))
    );
    const positions = await withDbRetry(() =>
      db.select().from(futuresPositionsTable)
        .where(eq(futuresPositionsTable.status, "open"))
    );

    /* build a price map from live market data */
    const priceMapRaw: Record<string, bigint> = {};
    for (const m of markets) {
      try {
        priceMapRaw[m.symbol] = toPriceRaw(m.lastPrice ?? "0");
      } catch {
        // skip malformed market prices
      }
    }

    /* --- update mark prices and unrealized PnL for all open positions --- */
    for (const pos of positions) {
      const baseSym = pos.symbol.replace("-PERP", "");
      const markRaw = priceMapRaw[baseSym] ?? priceMapRaw[pos.symbol] ?? (() => {
        try { return toPriceRaw(pos.markPrice); } catch { return 0n; }
      })();
      if (markRaw <= 0n) continue;

      const entryRaw = (() => { try { return toPriceRaw(pos.entryPrice); } catch { return 0n; } })();
      const qtyRaw = (() => { try { return toQtyRaw(pos.quantity); } catch { return 0n; } })();
      const marginRaw = (() => { try { return toMoneyRaw(pos.margin); } catch { return 1n; } })();
      if (entryRaw <= 0n || qtyRaw <= 0n || marginRaw <= 0n) continue;

      const priceDiffRaw = markRaw - entryRaw;
      const absPnlRaw = mulPriceQty({
        priceRaw: absBigInt(priceDiffRaw),
        priceDecimals: PRICE_DECIMALS,
        quantityRaw: qtyRaw,
        quantityDecimals: QTY_DECIMALS,
        outputDecimals: MONEY_DECIMALS,
        rounding: "floor",
      });
      // Long profits when price rises; short profits when price falls.
      const favorable = pos.side === "long" ? priceDiffRaw >= 0n : priceDiffRaw <= 0n;
      const upnlRaw = favorable ? absPnlRaw : -absPnlRaw;
      const upnlPct = (Number(formatUnits(upnlRaw, MONEY_DECIMALS)) / Number(formatUnits(marginRaw, MONEY_DECIMALS))) * 100;
      try {
        await withRetry(() => pool.query(
          `UPDATE futures_positions
           SET mark_price            = $1,
               unrealized_pnl        = $2,
               unrealized_pnl_percent = $3
           WHERE id = $4 AND status = 'open'`,
          [formatUnits(markRaw, PRICE_DECIMALS), formatUnits(upnlRaw, MONEY_DECIMALS), upnlPct.toFixed(4), pos.id],
        ), { maxAttempts: 2, baseDelayMs: 500 });
      } catch { /* non-fatal */ }
    }

    /* --- check and liquidate real positions --- */
    let realLiqFeesRaw = 0n;
    for (const pos of positions) {
      const baseSym = pos.symbol.replace("-PERP", "");
      const markRaw = priceMapRaw[baseSym] ?? priceMapRaw[pos.symbol] ?? (() => {
        try { return toPriceRaw(pos.markPrice); } catch { return 0n; }
      })();
      const liqRaw = (() => { try { return toPriceRaw(pos.liquidationPrice); } catch { return 0n; } })();
      if (markRaw <= 0n || liqRaw <= 0n) continue;

      const isLiquidated =
        (pos.side === "long"  && markRaw <= liqRaw) ||
        (pos.side === "short" && markRaw >= liqRaw);

      if (isLiquidated) {
        /* Delegate to the canonical liquidation function which:
         *   - confiscates (removes) the locked margin from futures_margin_accounts
         *   - marks the position row as "liquidated" with optimistic concurrency check
         * This replaces the previous raw DB update that left margin stranded. */
        const liqResult = await liquidateFuturesPosition(pos.id, formatUnits(markRaw, PRICE_DECIMALS));
        const feeRaw = mulDiv(toMoneyRaw(liqResult.loss), toFeeFractionRaw(LIQUIDATION_FEE), moneyUnit(), "floor");
        realLiqFeesRaw += feeRaw;

        logger.info(
          {
            positionId: pos.id,
            symbol: pos.symbol,
            side: pos.side,
            markPrice: formatUnits(markRaw, PRICE_DECIMALS),
            liqPrice: formatUnits(liqRaw, PRICE_DECIMALS),
            marginLost: liqResult.loss,
            fee: formatUnits(feeRaw, MONEY_DECIMALS),
          },
          "Futures profit engine: position liquidated",
        );
      }
    }

    const cycleIncomeRaw = realLiqFeesRaw;

    const prevRaw = toMoneyRaw((await getSetting("bot_liquidation_profit")) ?? "0");
    const newTotalRaw = prevRaw + cycleIncomeRaw;

    await setSetting("bot_liquidation_profit",     formatUnits(newTotalRaw, MONEY_DECIMALS));
    await setSetting("bot_last_liquidation_income", formatUnits(cycleIncomeRaw, MONEY_DECIMALS));
    await setSetting("bot_last_liquidation_at",     new Date().toISOString());
    await rebuildTotal();

  } catch (err) {
    if (isDbConnError(err)) logger.warn("Futures profit engine: liquidation cycle skipped — DB unavailable");
    else logger.error({ err }, "Futures profit engine: liquidation cycle failed");
  }
}

/* ── Public start function ──────────────────────────────────────────────── */
const NINETY_SECONDS = 90 * 1000;

export function startFuturesProfitEngine(): void {
  if (!FUTURES_SETTLEMENT_ACTIVE) {
    logger.info("Futures funding and liquidation workers are disabled until verified settlement is available.");
    return;
  }

  logger.info("Futures profit engine starting — funding rates & liquidations active");

  // No funding interval here: duplicate funding settlement removed (REAUDIT12).

  // liquidations: run every 90 s (raised from 60 s) to reduce overlap with
  // the liquidity bot (120 s cycle) and other workers — they will now
  // coincide only once every ~360 s instead of every 60 s.
  // First run is deferred by one full interval so the process is fully up
  // before touching the pool.
  guardedInterval("futures-liquidation", runLiquidationCycle, NINETY_SECONDS, {
    timeoutMs:      80_000,
    initialDelayMs: NINETY_SECONDS,
  });
}
