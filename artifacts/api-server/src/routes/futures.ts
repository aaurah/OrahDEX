import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { futuresPositionsTable, marketsTable, fundingRatesTable, fundingPaymentsTable } from "@workspace/db/schema";
import { eq, and, desc } from "drizzle-orm";
import crypto from "crypto";
import {
  openFuturesPosition,
  closeFuturesPosition,
  depositToFuturesMargin,
  getFuturesMarginBalance,
  computeLiquidationPrice,
} from "../lib/futuresSettlement.js";
import { verifyAndLockFunding } from "../lib/fundingVerifier.js";
import { isReservedLedgerIdentity } from "../lib/reservedLedgerIdentity.mjs";
import { fetchHlMarkets } from "../lib/hyperliquid.js";
import { requireWalletReadProof } from "../lib/walletReadAccess.js";

const router: IRouter = Router();

// Handler-level hard disable (REAUDIT12): even if the route gate above is
// removed, money handlers stay closed until auth/server-pricing/margin
// enforcement is implemented and independently re-audited.
const FUTURES_DISABLED_BODY = { error: "Futures trading is unavailable until wallet funding, settlement, and recovery are verified.", code: "FUTURES_SETTLEMENT_UNAVAILABLE" };
// Typed boolean (not literal) so the preserved handler bodies below
// still typecheck while unreachable.
const HANDLER_HARD_DISABLED: boolean = true;

// Futures execution is disabled until wallet funding, settlement, and recovery
// are independently verified. A read-only external reference feed is separate.
function normalizedGatePath(path: string): string {
  return (path || "/").toLowerCase().replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
}

router.use((req, res, next) => {
  // Allow read-only inspection of preserved rows; every futures mutation is blocked.
  // Express routes case-insensitively and tolerates trailing slashes, so the gate
  // must normalize the path before matching.
  const path = normalizedGatePath(req.path);
  const isTrading = req.method !== "GET" && (path === "/futures" || path.startsWith("/futures/"));
  if (isTrading) {
    return res.status(503).json({
      error: "Futures trading is unavailable until wallet funding, settlement, and recovery are verified.",
      code: "FUTURES_SETTLEMENT_UNAVAILABLE",
    });
  }
  return next();
});

// ── GET /futures/markets ─────────────────────────────────────────────────────
// Hyperliquid supplies reference data only. OrahDEX does not execute futures.
router.get("/futures/markets", async (_req, res) => {
  try {
    const hlMarkets = await fetchHlMarkets();
    const markets = hlMarkets
      .filter(m => Number.isFinite(m.markPrice) && m.markPrice > 0)
      .map(m => ({
        symbol: m.symbol,
        baseAsset: m.coin,
        quoteAsset: "USDT",
        lastPrice: m.markPrice,
        markPrice: m.markPrice,
        indexPrice: m.oraclePrice > 0 ? m.oraclePrice : null,
        volume24h: m.volume24h > 0 ? m.volume24h : null,
        openInterest: m.openInterest > 0 ? m.openInterest : null,
        fundingRate: m.fundingRate,
        fundingRatePct: m.fundingRate * 100,
        maxLeverage: m.maxLeverage,
        type: "futures",
        source: "hyperliquid",
        executionAvailable: false,
      }));
    res.setHeader("Cache-Control", "no-store");
    res.json(markets);
  } catch (err) {
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/futures/funding-rates", async (_req, res) => {
  try {
    const markets = await fetchHlMarkets();
    res.setHeader("Cache-Control", "no-store");
    res.json(markets.map(m => ({
      symbol: m.symbol,
      fundingRate: m.fundingRate,
      lastFundingRate: m.fundingRate,
      predictedFundingRate: m.fundingRate,
      interval: "8h",
      source: "hyperliquid",
      executionAvailable: false,
    })));
  } catch {
    res.status(503).json({ error: "External funding references are unavailable." });
  }
});

// ── GET /futures/funding-rate/:symbol (external reference only) ────────────────
router.get("/futures/funding-rate/:symbol", async (req, res) => {
  try {
    const requested = decodeURIComponent(req.params.symbol).replace("-PERP", "").replace("-", "/");
    const market = (await fetchHlMarkets()).find(m =>
      m.symbol === requested || m.symbol.replace("-PERP", "") === requested,
    );
    if (!market || !(market.markPrice > 0)) {
      res.status(404).json({ error: "No external funding reference is available for this symbol." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({
      symbol: market.symbol,
      fundingRate: market.fundingRate,
      fundingRatePct: market.fundingRate * 100,
      markPrice: market.markPrice,
      indexPrice: market.oraclePrice > 0 ? market.oraclePrice : null,
      premium: market.premium,
      source: "hyperliquid",
      executionAvailable: false,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get funding rate");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /futures/funding-history/:symbol ──────────────────────────────────────
router.get("/futures/funding-history/:symbol", async (req, res) => {
  try {
    const symbol = decodeURIComponent(req.params.symbol).replace("-PERP", "").replace("-", "/");
    const limit  = Math.min(parseInt((req.query.limit as string) ?? "100", 10), 500);

    const rows = await db
      .select()
      .from(fundingRatesTable)
      .where(eq(fundingRatesTable.symbol, symbol))
      .orderBy(desc(fundingRatesTable.createdAt))
      .limit(limit);

    res.setHeader("Cache-Control", "no-store");
    res.json(
      rows.map((r) => ({
        symbol:        r.symbol,
        fundingRate:   parseFloat(r.rate),
        fundingRatePct: parseFloat(r.rate) * 100,
        markPrice:     parseFloat(r.markPrice),
        indexPrice:    parseFloat(r.indexPrice),
        premium:       parseFloat(r.premium),
        nextFundingAt: r.nextFundingAt.toISOString(),
        timestamp:     r.createdAt.toISOString(),
        simulation:    true,
        verified:      false,
        notice:        "Legacy off-chain reference record; not a settled funding payment.",
      })),
    );
  } catch (err) {
    req.log.error({ err }, "Failed to get funding history");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /futures/funding-payments ─────────────────────────────────────────────
router.get("/futures/funding-payments", async (req, res) => {
  try {
    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }
    if (!requireWalletReadProof(req, res, walletAddress, "portfolio")) return;

    const payments = await db
      .select()
      .from(fundingPaymentsTable)
      .where(eq(fundingPaymentsTable.walletAddress, walletAddress))
      .orderBy(desc(fundingPaymentsTable.settledAt))
      .limit(200);

    res.json(
      payments.map((p) => ({
        id:           p.id,
        positionId:   p.positionId,
        symbol:       p.symbol,
        fundingRate:  parseFloat(p.fundingRate),
        positionSize: parseFloat(p.positionSize),
        payment:      parseFloat(p.payment),
        direction:    p.direction,
        settledAt:    p.settledAt.toISOString(),
        simulation:   true,
        funded:       false,
        payable:      false,
        notice:       "Legacy off-chain funding record; no payment was settled on-chain.",
      })),
    );
  } catch (err) {
    req.log.error({ err }, "Failed to get funding payments");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/futures/positions", async (req, res) => {
  try {
    const walletAddress = req.query.walletAddress as string;
    if (!walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }
    if (!requireWalletReadProof(req, res, walletAddress, "portfolio")) return;

    const positions = await db
      .select()
      .from(futuresPositionsTable)
      .where(eq(futuresPositionsTable.walletAddress, walletAddress));

    // Disable caching so the UI always gets fresh position data after trades
    res.setHeader("Cache-Control", "no-store");
    res.json(
      positions.map((p) => ({
        id: p.id,
        walletAddress: p.walletAddress,
        symbol: p.symbol,
        side: p.side,
        leverage: parseFloat(p.leverage),
        entryPrice: parseFloat(p.entryPrice),
        markPrice: parseFloat(p.markPrice),
        liquidationPrice: parseFloat(p.liquidationPrice),
        quantity: parseFloat(p.quantity),
        margin: parseFloat(p.margin),
        unrealizedPnl: parseFloat(p.unrealizedPnl),
        unrealizedPnlPercent: parseFloat(p.unrealizedPnlPercent),
        realizedPnl: parseFloat(p.realizedPnl),
        fundingFee: parseFloat(p.fundingFee),
        legacyStatus: p.status,
        status: "simulation",
        txid: p.txid,
        openedAt: p.openedAt.toISOString(),
        closedAt: p.closedAt?.toISOString(),
        simulation: true,
        funded: false,
        settlementAvailable: false,
        payoutEligible: false,
        notice: "Legacy off-chain position record. No verified futures margin or settlement backs this data.",
      }))
    );
  } catch (err) {
    req.log.error({ err }, "Failed to get futures positions");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/futures/positions", async (req, res) => {
  if (HANDLER_HARD_DISABLED) return res.status(503).json(FUTURES_DISABLED_BODY);
  try {
    const body = req.body;
    if (!body.walletAddress || !body.symbol || !body.side || !body.leverage || !body.quantity) {
      res.status(400).json({ error: "Missing required fields: walletAddress, symbol, side, leverage, quantity" });
      return;
    }

    // Normalize symbol: "BSV-USDT-PERP" → "BSV/USDT-PERP", strip -PERP suffix to look up base market
    const symbol = (body.symbol as string).replace(/^([A-Z0-9]+)-([A-Z0-9]+)(-PERP)?$/, "$1/$2$3");
    const baseMarketSymbol = symbol.replace("-PERP", "");
    const [market] = await db.select().from(marketsTable).where(eq(marketsTable.symbol, baseMarketSymbol));

    const rawEntry = body.price || (market ? parseFloat(market.lastPrice) : null);
    if (!rawEntry || rawEntry <= 0) {
      res.status(400).json({ error: `No market price available for ${symbol}. Please retry.` });
      return;
    }
    const entryPrice: number = parseFloat(rawEntry);
    const leverage  = parseFloat(body.leverage);
    const quantity  = parseFloat(body.quantity);
    if (body.side !== "long" && body.side !== "short") {
      res.status(400).json({ error: "side must be 'long' or 'short'" });
      return;
    }
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > 100) {
      res.status(400).json({ error: "leverage must be between 1 and 100" });
      return;
    }
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(entryPrice) || entryPrice <= 0) {
      res.status(400).json({ error: "quantity and entry price must be positive numbers" });
      return;
    }
    const margin    = (entryPrice * quantity) / leverage;

    if (isReservedLedgerIdentity(body.walletAddress)) {
      res.status(403).json({ error: "This ledger identity is reserved for system use.", code: "RESERVED_LEDGER_IDENTITY" });
      return;
    }
    if (body.walletSource !== "external" && body.walletSource !== "orah") {
      res.status(400).json({ error: "walletSource must be 'external' or 'orah'.", code: "UNSUPPORTED_WALLET_FORMAT" });
      return;
    }
    const walletSource = body.walletSource;

    const fundingVerif = await verifyAndLockFunding({
      walletAddress: body.walletAddress,
      kind:          "FUTURES",   // routes to futures_margin_accounts bucket
      walletSource,
      asset:         "USDT",
      amount:        margin.toFixed(8),
    });
    if (!fundingVerif.valid) {
      res.status(400).json({ error: fundingVerif.error, code: fundingVerif.code });
      return;
    }

    // ── Open position via futuresSettlement (locks margin + inserts row) ──
    const result = await openFuturesPosition({
      walletAddress: body.walletAddress,
      symbol,
      side:          body.side as "long" | "short",
      leverage,
      margin,
      quantity,
      entryPrice,
      fundingRef:    fundingVerif.fundingRef,
    });

    res.status(201).json({
      id:               result.positionId,
      walletAddress:    body.walletAddress,
      symbol,
      side:             body.side,
      leverage,
      entryPrice,
      markPrice:        entryPrice,
      liquidationPrice: result.liquidationPrice,
      quantity,
      margin,
      notionalValue:    result.notionalValue,
      openingFee:       result.openingFee,
      unrealizedPnl:    0,
      unrealizedPnlPercent: 0,
      realizedPnl:      0,
      fundingFee:       0,
      status:           "open",
      fundingRef:       fundingVerif.fundingRef,
      openedAt:         new Date().toISOString(),
      closedAt:         undefined,
    });
  } catch (err: any) {
    req.log.error({ err }, "Failed to open futures position");
    if (err?.message?.startsWith("INSUFFICIENT_FUTURES_MARGIN")) {
      res.status(400).json({ error: err.message, code: "INSUFFICIENT_FUTURES_MARGIN" });
    } else {
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

router.delete("/futures/positions/:positionId", async (req, res) => {
  if (HANDLER_HARD_DISABLED) return res.status(503).json(FUTURES_DISABLED_BODY);
  try {
    const body = req.body;
    if (!body.walletAddress) {
      res.status(400).json({ error: "walletAddress is required" });
      return;
    }

    // Verify the position belongs to this wallet before closing
    const [pos] = await db
      .select()
      .from(futuresPositionsTable)
      .where(
        and(
          eq(futuresPositionsTable.id, req.params.positionId),
          eq(futuresPositionsTable.walletAddress, body.walletAddress)
        )
      );

    if (!pos) {
      res.status(404).json({ error: "Position not found" });
      return;
    }
    if (pos.status !== "open") {
      res.status(400).json({ error: `Position is already ${pos.status}`, code: "POSITION_NOT_OPEN" });
      return;
    }

    // Always use the oracle-sourced mark price stored on the position.
    // Client-supplied markPrice is intentionally ignored to prevent profit
    // fabrication — users must not be able to self-report their close price.
    const markPrice = parseFloat(pos.markPrice);

    // closeFuturesPosition: computes PnL, releases margin ± PnL, marks row closed
    const closeResult = await closeFuturesPosition({
      positionId: req.params.positionId,
      markPrice,
    });

    // Re-read the updated position for the response
    const [closed] = await db
      .select()
      .from(futuresPositionsTable)
      .where(eq(futuresPositionsTable.id, req.params.positionId));

    res.json({
      id:               closed!.id,
      walletAddress:    closed!.walletAddress,
      symbol:           closed!.symbol,
      side:             closed!.side,
      leverage:         parseFloat(closed!.leverage),
      entryPrice:       parseFloat(closed!.entryPrice),
      markPrice:        parseFloat(closed!.markPrice),
      liquidationPrice: parseFloat(closed!.liquidationPrice),
      quantity:         parseFloat(closed!.quantity),
      margin:           parseFloat(closed!.margin),
      unrealizedPnl:    parseFloat(closed!.unrealizedPnl),
      unrealizedPnlPercent: parseFloat(closed!.unrealizedPnlPercent),
      realizedPnl:      closeResult.realizedPnl,
      returnedMargin:   closeResult.returnedMargin,
      closingFee:       closeResult.closingFee,
      fundingFee:       parseFloat(closed!.fundingFee),
      status:           closed!.status,
      txid:             closed!.txid,
      openedAt:         closed!.openedAt.toISOString(),
      closedAt:         closed!.closedAt?.toISOString(),
    });
  } catch (err: any) {
    req.log.error({ err }, "Failed to close futures position");
    if (err?.message?.startsWith("POSITION_NOT")) {
      res.status(400).json({ error: err.message });
    } else {
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

// ── POST /futures/margin/deposit ─────────────────────────────────────────────
// Transfer USDT from the spot wallet into the futures margin account.
// This is the ONLY authorised cross-bucket pathway.
router.post("/futures/margin/deposit", async (req, res) => {
  if (HANDLER_HARD_DISABLED) return res.status(503).json(FUTURES_DISABLED_BODY);
  try {
    const { walletAddress, amount } = req.body;
    if (!walletAddress || !amount) {
      res.status(400).json({ error: "walletAddress and amount are required" });
      return;
    }
    const amt = parseFloat(amount);
    if (!isFinite(amt) || amt <= 0) {
      res.status(400).json({ error: "amount must be a positive number" });
      return;
    }
    await depositToFuturesMargin(walletAddress, amt);
    const balance = await getFuturesMarginBalance(walletAddress);
    res.json({ success: true, walletAddress, deposited: amt, balance });
  } catch (err) {
    req.log.error({ err }, "Failed to deposit futures margin");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /futures/margin/:walletAddress ───────────────────────────────────────
// Returns the futures margin account balance (separate from spot user_balances).
router.get("/futures/margin/:walletAddress", async (req, res) => {
  if (!requireWalletReadProof(req, res, req.params.walletAddress, "portfolio")) return;
  try {
    const balance = await getFuturesMarginBalance(req.params.walletAddress);
    res.json({ walletAddress: req.params.walletAddress, asset: "USDT", ...balance });
  } catch (err) {
    req.log.error({ err }, "Failed to get futures margin");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
