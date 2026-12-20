/**
 * Genesis Liquidity Engine — Virtual AMM (Linear Bonding Curve)
 *
 * Provides $8,500 USDT of virtual depth for every asset with no real liquidity needed.
 *
 * price(s) = basePrice + slope × s
 * buyCost(n, s)    = (price(s) + price(s+n)) × n / 2
 * sellPayout(n, s) = (price(s) + price(s-n)) × n / 2
 *
 * Calibration: slope = 0.01 × spotPrice² / 8500
 * → buying $8,500 worth moves price by ~1%
 */
import { Router } from "express";
import { db, withDbRetry } from "@workspace/db";
import { platformSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { logger } from "../lib/logger.js";

const GENESIS_DEPTH_USD = 8_500; // virtual depth target
const SWAP_FEE = 0.003;          // 0.3% total fee
const LP_FEE_SHARE = 5 / 6;
const PROTOCOL_FEE_SHARE = 1 / 6;

interface Trade {
  id: string;
  time: number;
  side: "buy" | "sell";
  amount: number;
  price: number;
  total: number;
  wallet?: string;
}

interface PricePoint {
  time: number;
  price: number;
}

interface VammMarket {
  symbol: string;
  quoteSymbol: "USDT";
  basePrice: number;
  slope: number;
  supply: number;
  treasury: number;
  volume24h: number;
  volumeResetAt: number;
  trades: Trade[];
  priceHistory: PricePoint[];
  seedPrice: number;
  lastUpdated: number;
}

/* ── Seed prices (USDT per 1 base unit) — updated Apr 2026 ───────────────── */
const SEED_PRICES: Record<string, number> = {
  BTC: 83_000, ETH: 1_800, SOL: 130,  BSV: 17,   BNB: 580,
  XRP: 2.20,   ADA: 0.60,  DOGE: 0.17, DOT: 5.5,  LINK: 13,
  AVAX: 20,    MATIC: 0.30, LTC: 90,  BCH: 380,  UNI: 6.5,
  AAVE: 140,   MKR: 1_700, COMP: 40,  CRV: 0.42, SNX: 1.50,
  SUSHI: 0.90, ZRX: 0.28,  BAT: 0.17, ENJ: 0.20, MANA: 0.28,
  SAND: 0.32,  AXS: 4.2,   GALA: 0.020, CHZ: 0.065, FLOW: 0.48,
  NEAR: 4.0,   ALGO: 0.14, ATOM: 5.0, FTM: 0.38, ONE: 0.010,
  ROSE: 0.055, BAND: 0.95, REN: 0.040, OMG: 0.38, TRX: 0.11,
  BTT: 0.00000085, WIN: 0.000055, JST: 0.022, "1INCH": 0.24,
  IMX: 1.30,   INJ: 18,    APT: 6.8,  ARB: 0.90, OP: 1.80,
  SEI: 0.32,   SUI: 2.10,  PEPE: 0.0000075, SHIB: 0.0000110,
  FLOKI: 0.000145, WIF: 1.80, BONK: 0.0000185,
};

/* ── Calibrate curve for a given spot price ─────────────────────────────── */
function calibrate(spotPrice: number): Pick<VammMarket, "basePrice" | "slope" | "supply" | "treasury"> {
  // slope calibrated so $8500 of buys → 1% price impact
  const slope = (0.01 * spotPrice * spotPrice) / GENESIS_DEPTH_USD;
  // Start with price(0) = spotPrice (sell curve goes down from here)
  const basePrice = spotPrice;
  const supply = 0;
  // Pre-fund treasury so sells are immediately possible
  const treasury = GENESIS_DEPTH_USD * 3;
  return { basePrice, slope, supply, treasury };
}

/* ── In-memory market state ─────────────────────────────────────────────── */
const markets = new Map<string, VammMarket>();

function initMarkets() {
  for (const [sym, price] of Object.entries(SEED_PRICES)) {
    const cal = calibrate(price);
    markets.set(sym, {
      symbol: sym,
      quoteSymbol: "USDT",
      ...cal,
      volume24h: 0,
      volumeResetAt: Date.now() + 86_400_000,
      trades: [],
      priceHistory: [{ time: Date.now() - 3_600_000, price }, { time: Date.now(), price }],
      seedPrice: price,
      lastUpdated: Date.now(),
    });
  }
}
initMarkets();

/* ── DB persistence ─────────────────────────────────────────────────────── */

const VAMM_STATE_KEY = "vamm_state_v1";

type PersistedMarket = Pick<VammMarket,
  "supply" | "treasury" | "basePrice" | "slope" | "seedPrice" | "volume24h" | "volumeResetAt"
>;

async function loadPersistedState(): Promise<void> {
  const rows = await withDbRetry(() =>
    db.select().from(platformSettingsTable).where(eq(platformSettingsTable.key, VAMM_STATE_KEY))
  );
  if (!rows[0]) return;
  const saved = JSON.parse(rows[0].value) as Record<string, PersistedMarket>;
  let restored = 0;
  for (const [sym, s] of Object.entries(saved)) {
    const m = markets.get(sym);
    if (!m) continue;
    m.supply        = s.supply;
    m.treasury      = s.treasury;
    m.basePrice     = s.basePrice;
    m.slope         = s.slope;
    m.seedPrice     = s.seedPrice;
    m.volume24h     = s.volume24h;
    m.volumeResetAt = s.volumeResetAt;
    restored++;
  }
  logger.info({ restored }, "vAMM: restored persisted state");
}

async function saveVammState(): Promise<void> {
  const state: Record<string, PersistedMarket> = {};
  for (const [sym, m] of markets.entries()) {
    state[sym] = {
      supply:        m.supply,
      treasury:      m.treasury,
      basePrice:     m.basePrice,
      slope:         m.slope,
      seedPrice:     m.seedPrice,
      volume24h:     m.volume24h,
      volumeResetAt: m.volumeResetAt,
    };
  }
  const value = JSON.stringify(state);
  await withDbRetry(() =>
    db.insert(platformSettingsTable)
      .values({ key: VAMM_STATE_KEY, value })
      .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } })
  );
}

// Best-effort state recovery on startup; markets are already seeded from SEED_PRICES
(async () => {
  try { await loadPersistedState(); }
  catch (err) { logger.warn({ err }, "vAMM: failed to load persisted state, using seed prices"); }
})();

// Persist every 5 minutes
setInterval(() => {
  saveVammState().catch(err => logger.warn({ err }, "vAMM: failed to persist state"));
}, 5 * 60_000);

// Reset 24h volume daily
setInterval(() => {
  const now = Date.now();
  for (const m of markets.values()) {
    if (now >= m.volumeResetAt) {
      m.volume24h = 0;
      m.volumeResetAt = now + 86_400_000;
    }
  }
}, 60_000);

/* ── Pure math ──────────────────────────────────────────────────────────── */
function currentPrice(m: VammMarket): number {
  return m.basePrice + m.slope * m.supply;
}

function buyCost(m: VammMarket, tokenAmt: number): number {
  const p0 = m.basePrice + m.slope * m.supply;
  const p1 = m.basePrice + m.slope * (m.supply + tokenAmt);
  return ((p0 + p1) / 2) * tokenAmt;
}

function sellPayout(m: VammMarket, tokenAmt: number): number {
  const safeAmt = Math.min(tokenAmt, m.supply);
  if (safeAmt <= 0) return 0;
  const p0 = m.basePrice + m.slope * m.supply;
  const p1 = m.basePrice + m.slope * (m.supply - safeAmt);
  return ((p0 + p1) / 2) * safeAmt;
}

function priceImpactPct(m: VammMarket, tokenAmt: number, side: "buy" | "sell"): number {
  const p0 = currentPrice(m);
  const newSupply = side === "buy" ? m.supply + tokenAmt : Math.max(0, m.supply - tokenAmt);
  const p1 = m.basePrice + m.slope * newSupply;
  return Math.abs((p1 - p0) / p0) * 100;
}

// Invert buy cost: given USDT in, solve quadratic for token amount
function tokensForUsd(m: VammMarket, usdIn: number): number {
  const a = m.slope / 2;
  const b = m.basePrice + m.slope * m.supply;
  const c = -usdIn;
  if (Math.abs(a) < 1e-30) return usdIn / b; // linear case
  const disc = b * b - 4 * a * c;
  return disc >= 0 ? (-b + Math.sqrt(disc)) / (2 * a) : usdIn / currentPrice(m);
}

/* ── Router ─────────────────────────────────────────────────────────────── */
const router = Router();

/* GET /api/genesis/markets */
router.get("/genesis/markets", (_req, res) => {
  const result = Array.from(markets.values()).map(m => {
    const price = currentPrice(m);
    const open24h = m.priceHistory.length > 1 ? m.priceHistory[0].price : price;
    const change24h = open24h > 0 ? ((price - open24h) / open24h) * 100 : 0;
    return {
      symbol: m.symbol,
      quoteSymbol: m.quoteSymbol,
      price,
      supply: m.supply,
      marketCap: price * m.supply,
      treasury: m.treasury,
      volume24h: m.volume24h,
      change24h,
      seedPrice: m.seedPrice,
      tradeCount: m.trades.length,
    };
  });
  res.json(result);
});

/* GET /api/genesis/market/:symbol */
router.get("/genesis/market/:symbol", (req, res) => {
  const m = markets.get(req.params.symbol?.toUpperCase());
  if (!m) { res.status(404).json({ error: "Market not found" }); return; }

  const price = currentPrice(m);
  const open24h = m.priceHistory.length > 0 ? m.priceHistory[0].price : price;
  const change24h = open24h > 0 ? ((price - open24h) / open24h) * 100 : 0;

  res.json({
    symbol: m.symbol,
    quoteSymbol: m.quoteSymbol,
    price,
    supply: m.supply,
    marketCap: price * m.supply,
    treasury: m.treasury,
    volume24h: m.volume24h,
    change24h,
    virtualDepthUsd: GENESIS_DEPTH_USD,
    trades: m.trades.slice(0, 30),
    priceHistory: m.priceHistory.slice(-100),
    curve: {
      basePrice: m.basePrice,
      slope: m.slope,
    },
  });
});

/* GET /api/genesis/quote */
router.get("/genesis/quote", (req, res) => {
  const { symbol, side, usdtAmount, tokenAmount } = req.query as Record<string, string>;
  const m = markets.get(symbol?.toUpperCase());
  if (!m) { res.status(404).json({ error: `Market not found: ${symbol}` }); return; }
  if (side !== "buy" && side !== "sell") { res.status(400).json({ error: "side must be buy or sell" }); return; }

  const price = currentPrice(m);

  if (side === "buy") {
    const usdIn = Math.max(0, parseFloat(usdtAmount ?? "0"));
    if (!usdIn) { res.status(400).json({ error: "usdtAmount must be > 0" }); return; }
    const tokensOut = tokensForUsd(m, usdIn);
    const cost = buyCost(m, tokensOut);
    const fee = cost * SWAP_FEE;
    const impact = priceImpactPct(m, tokensOut, "buy");
    const priceAfter = m.basePrice + m.slope * (m.supply + tokensOut);

    res.json({
      symbol, side, usdtIn: usdIn, tokensOut, price: cost / tokensOut,
      priceAfter, priceImpactPct: impact,
      fee, feeLp: fee * LP_FEE_SHARE, feeProtocol: fee * PROTOCOL_FEE_SHARE,
      marketPrice: price, slippage: impact / 100,
    });
  } else {
    const tokIn = Math.max(0, parseFloat(tokenAmount ?? "0"));
    if (!tokIn) { res.status(400).json({ error: "tokenAmount must be > 0" }); return; }
    const payout = sellPayout(m, tokIn);
    const fee = payout * SWAP_FEE;
    const usdtOut = payout - fee;
    const impact = priceImpactPct(m, tokIn, "sell");
    const priceAfter = m.basePrice + m.slope * Math.max(0, m.supply - tokIn);

    res.json({
      symbol, side, tokensIn: tokIn, usdtOut, price: payout / tokIn,
      priceAfter, priceImpactPct: impact,
      fee, feeLp: fee * LP_FEE_SHARE, feeProtocol: fee * PROTOCOL_FEE_SHARE,
      marketPrice: price, slippage: impact / 100,
    });
  }
});

/* POST /api/genesis/swap */
// Hard caps prevent a malformed or hostile request from blowing up the
// virtual-AMM accounting (m.supply / m.treasury are floats — Infinity or
// NaN would brick the market permanently).
const MAX_GENESIS_USD     = 1_000_000_000;   // $1B per swap
const MAX_GENESIS_TOKENS  = 1e12;
router.post("/genesis/swap", (req, res) => {
  // Hard stop for the wallet-to-wallet spot-only pilot; no environment override.
  if (true as boolean) { res.status(503).json({ code: "SPOT_ONLY_PRODUCT_DISABLED", error: "This financial product is disabled during spot-only rollout." }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const symbol = typeof body.symbol === "string" ? body.symbol : "";
  const side   = body.side;
  const wallet = typeof body.wallet === "string" ? body.wallet : undefined;

  if (!symbol)                                         { res.status(400).json({ error: "symbol is required" });           return; }
  if (side !== "buy" && side !== "sell")               { res.status(400).json({ error: "side must be 'buy' or 'sell'" }); return; }

  const m = markets.get(symbol.toUpperCase());
  if (!m) { res.status(404).json({ error: `Market not found: ${symbol}` }); return; }

  const price = currentPrice(m);
  void price;
  const tradeId = Math.random().toString(36).slice(2, 10).toUpperCase();

  if (side === "buy") {
    const raw = body.usdtAmount;
    const usdIn = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isFinite(usdIn) || usdIn <= 0) {
      res.status(400).json({ error: "usdtAmount must be a finite number > 0" }); return;
    }
    if (usdIn > MAX_GENESIS_USD) {
      res.status(400).json({ error: `usdtAmount exceeds max ${MAX_GENESIS_USD}` }); return;
    }

    const tokensOut = tokensForUsd(m, usdIn);
    const cost = buyCost(m, tokensOut);
    const fee = cost * SWAP_FEE;
    const avgPrice = cost / tokensOut;

    m.supply += tokensOut;
    m.treasury += cost * (1 - PROTOCOL_FEE_SHARE * SWAP_FEE);
    m.volume24h += cost;
    m.lastUpdated = Date.now();

    const trade: Trade = { id: tradeId, time: Date.now(), side: "buy", amount: tokensOut, price: avgPrice, total: cost, wallet };
    m.trades = [trade, ...m.trades].slice(0, 100);
    m.priceHistory = [...m.priceHistory, { time: Date.now(), price: currentPrice(m) }].slice(-200);

    logger.info({ tradeId, symbol, side, usdIn, tokensOut, avgPrice }, "Genesis swap executed");
    res.json({ success: true, tradeId, side: "buy", tokensReceived: tokensOut, usdtSpent: cost, fee, avgPrice, newPrice: currentPrice(m), trade });

  } else {
    const raw = body.tokenAmount;
    const tokIn = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isFinite(tokIn) || tokIn <= 0) {
      res.status(400).json({ error: "tokenAmount must be a finite number > 0" }); return;
    }
    if (tokIn > MAX_GENESIS_TOKENS) {
      res.status(400).json({ error: `tokenAmount exceeds max ${MAX_GENESIS_TOKENS}` }); return;
    }
    if (tokIn > m.supply) {
      res.status(400).json({ error: "tokenAmount exceeds available supply" }); return;
    }

    const payout = sellPayout(m, tokIn);
    const fee = payout * SWAP_FEE;
    const usdtOut = payout - fee;
    if (m.treasury < usdtOut) { res.status(400).json({ error: "Treasury depth exceeded — try a smaller amount" }); return; }

    const avgPrice = payout / tokIn;
    m.supply = Math.max(0, m.supply - tokIn);
    m.treasury -= usdtOut;
    m.volume24h += payout;
    m.lastUpdated = Date.now();

    const trade: Trade = { id: tradeId, time: Date.now(), side: "sell", amount: tokIn, price: avgPrice, total: usdtOut, wallet };
    m.trades = [trade, ...m.trades].slice(0, 100);
    m.priceHistory = [...m.priceHistory, { time: Date.now(), price: currentPrice(m) }].slice(-200);

    logger.info({ tradeId, symbol, side, tokIn, usdtOut, avgPrice }, "Genesis swap executed");
    res.json({ success: true, tradeId, side: "sell", usdtReceived: usdtOut, tokensSold: tokIn, fee, avgPrice, newPrice: currentPrice(m), trade });
  }
});

/* ── External price updater (called by market price engine) ─────────────── */
export function updateGenesisPrice(symbol: string, newSpotPrice: number): void {
  const m = markets.get(symbol.toUpperCase());
  if (!m || newSpotPrice <= 0) return;

  const currentP = currentPrice(m);
  const diverge  = Math.abs(currentP - newSpotPrice) / newSpotPrice;

  // Recalibrate basePrice preserving current supply so on-chain holdings stay valid
  const targetBase = newSpotPrice - m.slope * newSpotPrice / m.seedPrice * m.supply;
  if (targetBase <= 0) {
    // Full hard reset when curve can't represent the price — rare edge case
    const cal = calibrate(newSpotPrice);
    m.basePrice = cal.basePrice;
    m.slope     = cal.slope;
    m.seedPrice = newSpotPrice;
    m.lastUpdated = Date.now();
    return;
  }

  // If divergence > 2% snap immediately; otherwise blend 50% each tick
  const weight = diverge > 0.02 ? 1.0 : 0.5;
  m.basePrice  = m.basePrice * (1 - weight) + targetBase * weight;
  // Also recalibrate slope proportionally to new price so depth stays ~$8500
  const newSlope = (0.01 * newSpotPrice * newSpotPrice) / GENESIS_DEPTH_USD;
  m.slope        = m.slope * (1 - weight) + newSlope * weight;
  m.seedPrice    = newSpotPrice;
  m.lastUpdated  = Date.now();
}

export function getGenesisMarket(symbol: string): VammMarket | undefined {
  return markets.get(symbol.toUpperCase());
}

export default router;
