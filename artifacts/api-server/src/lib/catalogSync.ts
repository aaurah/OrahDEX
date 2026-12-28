/**
 * catalogSync.ts — Coin catalog + quotable pair-matrix snapshot (SimpleSwap).
 * LetsExchange ceased operations 2026-10-01; its /v2/coins catalog 403s.
 * Fetches the SimpleSwap currency catalog, persists it to coin_catalog,
 * then materializes symbol x major-quote pairs into pair_matrix (quotable
 * listings, not executable orderbook liquidity). Runs at startup (+30 s
 * grace) and every 6 h. Prices are NOT stored — cross-rates are computed
 * at query time from Binance/Gate/CoinGecko USD references.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import { fetchSSCurrencies, isSimpleSwapConfigured } from "./simpleswap.js";
import { normalizeSimpleSwapCurrency, catalogPairs, catalogStaleness, CATALOG_SOURCE, withTimeout } from "./catalogUsdSync.mjs";

const MATRIX_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INSERT_CHUNK = 25000;

let syncRunning = false;
let lastSyncAt: number | null = null;
let lastSyncStats: { coins: number; pairs: number; ms: number } | null = null;
let lastSyncError: string | null = null;

async function ensureTables(): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS coin_catalog (
    symbol       TEXT NOT NULL,
    name         TEXT,
    network      TEXT,
    network_name TEXT,
    image        TEXT,
    has_extra_id BOOLEAN NOT NULL DEFAULT false,
    min_amount   TEXT,
    max_amount   TEXT,
    raw          JSONB,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (symbol, network)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS pair_matrix (
    base  TEXT NOT NULL,
    quote TEXT NOT NULL,
    PRIMARY KEY (base, quote)
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pair_matrix_quote ON pair_matrix (quote)`);
}

async function fetchAllCoins() {
  if (!isSimpleSwapConfigured()) {
    throw new Error("SimpleSwap catalog unavailable: SIMPLESWAP_API_KEY not configured");
  }
  const currencies = await withTimeout(fetchSSCurrencies(), 15_000, "SimpleSwap catalog fetch");
  if (!currencies.length) {
    throw new Error("SimpleSwap catalog unavailable: get_all_currencies returned no currencies");
  }
  return currencies
    .map(c => normalizeSimpleSwapCurrency(c))
    .filter((c): c is NonNullable<typeof c> => Boolean(c?.symbol));
}

export async function triggerCatalogSync(): Promise<void> {
  if (syncRunning) return;
  syncRunning = true;
  const t0 = Date.now();
  try {
    await ensureTables();
    const coins = await fetchAllCoins();

    // Replace catalog atomically: truncate + dedupe + plain chunked inserts
    const uniq = new Map<string, (typeof coins)[number]>();
    for (const c of coins) uniq.set(`${c.symbol}|${c.network ?? ""}`, c);
    const clean = [...uniq.values()];
    await pool.query(`TRUNCATE coin_catalog`);
    for (let i = 0; i < clean.length; i += 500) {
      const chunk = clean.slice(i, i + 500);
      const vals: unknown[] = [];
      const ph = chunk.map((c, j) => {
        const b = j * 9;
        vals.push(c.symbol, c.name, c.network, c.network_name, c.image, c.has_extra_id, c.min_amount, c.max_amount, c.raw);
        return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},now())`;
      }).join(",");
      try {
        await pool.query(
          `INSERT INTO coin_catalog (symbol,name,network,network_name,image,has_extra_id,min_amount,max_amount,raw,updated_at)
           VALUES ${ph}`, vals);
      } catch (err) {
        throw new Error(`coin insert chunk ${i / 500} failed: ${(err as Error)?.message ?? String(err)}`);
      }
    }

    // Unique symbols x major quotes -> quotable pair matrix. The old
    // all-to-all matrix claimed pairs no venue quotes; major-quote pairs
    // match the SimpleSwap pair sync and stay bounded (~symbols x 22).
    const symbols = [...new Set(coins.map(c => c.symbol))].sort();
    await pool.query(`TRUNCATE pair_matrix`);
    let pairs = 0;
    let params: string[] = [];
    let args: unknown[] = [];
    let n = 0;
    for (const [b, q] of catalogPairs(symbols)) {
      n++; args.push(b, q);
      params.push(`($${n*2-1},$${n*2})`);
      if (params.length >= INSERT_CHUNK) {
        await pool.query(`INSERT INTO pair_matrix (base, quote) VALUES ${params.join(",")} ON CONFLICT DO NOTHING`, args);
        pairs += params.length; params = []; args = []; n = 0;
      }
    }
    if (params.length) { await pool.query(`INSERT INTO pair_matrix (base, quote) VALUES ${params.join(",")} ON CONFLICT DO NOTHING`, args); pairs += params.length; }

    lastSyncAt = Date.now();
    lastSyncError = null;
    lastSyncStats = { coins: coins.length, pairs, ms: Date.now() - t0 };
    logger.info(lastSyncStats, "catalog sync: complete");
  } catch (e) {
    // Sanitised reason only (no provider payload/keys) so /catalog/stats
    // can explain an empty catalog instead of presenting a fake zero.
    lastSyncError = String((e as Error)?.message ?? e).slice(0, 200);
    logger.error({ err: e }, "catalog sync: failed");
  } finally {
    syncRunning = false;
  }
}

export function getCatalogStatus() {
  const { stale, ageMs } = catalogStaleness(lastSyncAt);
  return { running: syncRunning, lastSyncAt, lastSyncStats, lastSyncError,
    source: CATALOG_SOURCE, stale, ageMs };
}

// Boot: grace 30 s, then sync; repeat every 6 h
setTimeout(() => { triggerCatalogSync().catch(() => {}); }, 30_000).unref?.();
setInterval(() => { triggerCatalogSync().catch(() => {}); }, MATRIX_SYNC_INTERVAL_MS).unref?.();
