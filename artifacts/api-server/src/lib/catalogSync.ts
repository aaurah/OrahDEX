/**
 * catalogSync.ts — Coin catalog + generated pair-candidate snapshot
 * (SimpleSwap). Catalog identity is provider ticker+network(+contract),
 * never symbol alone, and every record is unverified discovery data:
 * settlementVerified is always false here. Snapshot replacement is one
 * DB transaction under an advisory lock, so a failed sync preserves the
 * previous valid snapshot. Legacy symbol tables are refreshed in the
 * same transaction for compatibility; v2 tables carry canonical IDs.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import { fetchSSCurrencies, isSimpleSwapConfigured } from "./simpleswap.js";
import {
  normalizeSimpleSwapCurrency, catalogPairs, catalogPairCandidates,
  dedupeCatalogCoins, catalogStaleness, CATALOG_SOURCE, withTimeout,
} from "./catalogUsdSync.mjs";

const MATRIX_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const CATALOG_SYNC_COOLDOWN_MS = 5 * 60 * 1000;
const INSERT_CHUNK = 25000;

let syncRunning = false;
let lastSyncAt: number | null = null;
let lastSyncStartedAt: number | null = null;
let lastSyncStats: { coins: number; pairs: number; ms: number; quarantined: number } | null = null;
let lastSyncError: string | null = null;

async function ensureTables(): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS coin_catalog (
    symbol TEXT NOT NULL, name TEXT, network TEXT, network_name TEXT,
    image TEXT, has_extra_id BOOLEAN NOT NULL DEFAULT false,
    min_amount TEXT, max_amount TEXT, raw JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (symbol, network))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS pair_matrix (
    base TEXT NOT NULL, quote TEXT NOT NULL, PRIMARY KEY (base, quote))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pair_matrix_quote ON pair_matrix (quote)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS coin_catalog_v2 (
    asset_id TEXT PRIMARY KEY, provider_ticker TEXT NOT NULL,
    contract_address TEXT, identity_status TEXT NOT NULL,
    settlement_verified BOOLEAN NOT NULL DEFAULT false,
    symbol TEXT NOT NULL, name TEXT, network TEXT, network_name TEXT,
    image TEXT, has_extra_id BOOLEAN NOT NULL DEFAULT false,
    min_amount TEXT, max_amount TEXT, raw JSONB,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS pair_matrix_v2 (
    base_asset_id TEXT NOT NULL, base TEXT NOT NULL, base_network TEXT,
    quote_asset_id TEXT, quote TEXT NOT NULL,
    classification TEXT NOT NULL DEFAULT 'generated_candidate',
    executable BOOLEAN NOT NULL DEFAULT false,
    identity_verified BOOLEAN NOT NULL DEFAULT false,
    settlement_verified BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (base_asset_id, quote))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pair_matrix_v2_quote ON pair_matrix_v2 (quote)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_pair_matrix_v2_base ON pair_matrix_v2 (base)`);
}

async function fetchAllCoins() {
  if (!isSimpleSwapConfigured()) {
    throw new Error("SimpleSwap catalog unavailable: SIMPLESWAP_API_KEY not configured");
  }
  const currencies = await withTimeout(fetchSSCurrencies(), 15_000, "SimpleSwap catalog fetch");
  if (!currencies.length) {
    throw new Error("SimpleSwap catalog unavailable: get_all_currencies returned no currencies");
  }
  const normalized = currencies
    .map(c => normalizeSimpleSwapCurrency(c))
    .filter((c): c is NonNullable<typeof c> => Boolean(c?.symbol));
  return dedupeCatalogCoins(normalized);
}

export async function triggerCatalogSync(
  { force = false }: { force?: boolean } = {},
): Promise<{ started: boolean; reason?: string }> {
  if (syncRunning) return { started: false, reason: "already_running" };
  if (!force && lastSyncStartedAt && Date.now() - lastSyncStartedAt < CATALOG_SYNC_COOLDOWN_MS) {
    return { started: false, reason: "cooldown" };
  }
  syncRunning = true;
  lastSyncStartedAt = Date.now();
  const t0 = Date.now();
  try {
    await ensureTables();
    const { coins: clean, quarantined } = await fetchAllCoins();
    if (!clean.length) throw new Error("SimpleSwap catalog unavailable: no valid currencies");
    const candidates = catalogPairCandidates(clean);
    const symbols = [...new Set(clean.map(c => c.symbol))].sort();
    const legacyPairs = catalogPairs(symbols);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize snapshot publishers across processes; xact lock releases
      // on commit/rollback, and readers keep the old snapshot until commit.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('orahdex-catalog-sync'))`);
      await client.query(`TRUNCATE coin_catalog_v2, pair_matrix_v2, coin_catalog, pair_matrix`);
      for (let i = 0; i < clean.length; i += 500) {
        const chunk = clean.slice(i, i + 500);
        const vals: unknown[] = [];
        const ph = chunk.map((c, j) => {
          const b = j * 13;
          vals.push(c.assetId, c.providerTicker, c.contractAddress, c.identityStatus,
            c.symbol, c.name, c.network, c.network_name, c.image, c.has_extra_id,
            c.min_amount, c.max_amount, c.raw);
          return `($${b+1},$${b+2},$${b+3},$${b+4},false,$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},$${b+10},$${b+11},$${b+12},$${b+13},now())`;
        }).join(",");
        await client.query(
          `INSERT INTO coin_catalog_v2 (asset_id,provider_ticker,contract_address,identity_status,settlement_verified,symbol,name,network,network_name,image,has_extra_id,min_amount,max_amount,raw,updated_at)
           VALUES ${ph}`, vals);
      }
      // Legacy symbol table: one row per symbol+network (display compat).
      const legacy = new Map<string, (typeof clean)[number]>();
      for (const c of clean) legacy.set(`${c.symbol}|${c.network ?? ""}`, c);
      const legacyRows = [...legacy.values()];
      for (let i = 0; i < legacyRows.length; i += 500) {
        const chunk = legacyRows.slice(i, i + 500);
        const vals: unknown[] = [];
        const ph = chunk.map((c, j) => {
          const b = j * 9;
          vals.push(c.symbol, c.name, c.network, c.network_name, c.image, c.has_extra_id, c.min_amount, c.max_amount, c.raw);
          return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},now())`;
        }).join(",");
        await client.query(
          `INSERT INTO coin_catalog (symbol,name,network,network_name,image,has_extra_id,min_amount,max_amount,raw,updated_at)
           VALUES ${ph}`, vals);
      }
      let pairs = 0;
      for (let i = 0; i < candidates.length; i += INSERT_CHUNK) {
        const chunk = candidates.slice(i, i + INSERT_CHUNK);
        const vals: unknown[] = [];
        const ph = chunk.map((c, j) => {
          const b = j * 4;
          vals.push(c.baseAssetId, c.baseSymbol, c.baseNetwork, c.quoteSymbol);
          return `($${b+1},$${b+2},$${b+3},NULL,$${b+4},'generated_candidate',false,false,false)`;
        }).join(",");
        await client.query(
          `INSERT INTO pair_matrix_v2 (base_asset_id,base,base_network,quote_asset_id,quote,classification,executable,identity_verified,settlement_verified)
           VALUES ${ph} ON CONFLICT DO NOTHING`, vals);
        pairs += chunk.length;
      }
      for (let i = 0; i < legacyPairs.length; i += INSERT_CHUNK) {
        const chunk = legacyPairs.slice(i, i + INSERT_CHUNK);
        const vals: unknown[] = [];
        const ph = chunk.map(([b, q], j) => { vals.push(b, q); return `($${j*2+1},$${j*2+2})`; }).join(",");
        await client.query(`INSERT INTO pair_matrix (base, quote) VALUES ${ph} ON CONFLICT DO NOTHING`, vals);
      }
      await client.query("COMMIT");
      lastSyncAt = Date.now();
      lastSyncError = null;
      lastSyncStats = { coins: clean.length, pairs, ms: Date.now() - t0, quarantined: quarantined.length };
      logger.info(lastSyncStats, "catalog sync: complete");
      return { started: true };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    lastSyncError = String((e as Error)?.message ?? e).slice(0, 200);
    logger.error({ err: e }, "catalog sync: failed");
    return { started: false, reason: "failed" };
  } finally {
    syncRunning = false;
  }
}

export function getCatalogStatus() {
  const { stale, ageMs } = catalogStaleness(lastSyncAt);
  return { running: syncRunning, lastSyncAt, lastSyncStats, lastSyncError,
    source: CATALOG_SOURCE, stale, ageMs,
    identityModel: "provider_ticker_network_contract", settlementVerified: false };
}

setTimeout(() => { triggerCatalogSync({ force: true }).catch(() => {}); }, 30_000).unref?.();
setInterval(() => { triggerCatalogSync({ force: true }).catch(() => {}); }, MATRIX_SYNC_INTERVAL_MS).unref?.();
