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
  planArrayInsertChunks, planValuesInsertChunks,
} from "./catalogUsdSync.mjs";

const MATRIX_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const CATALOG_SYNC_COOLDOWN_MS = 5 * 60 * 1000;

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
    settlement_verified BOOLEAN NOT NULL DEFAULT false)`);
  // Identity PK: distinct quote_asset_id values sharing one quote symbol
  // must coexist; old symbol-only key collapsed them
  // via ON CONFLICT DO NOTHING. COALESCE keeps ambiguous NULL-quote rows
  // unique per symbol without guessing an identity.
  await pool.query(`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='pair_matrix_v2_pkey'
               AND conrelid='pair_matrix_v2'::regclass) THEN
      ALTER TABLE pair_matrix_v2 DROP CONSTRAINT pair_matrix_v2_pkey;
    END IF; END $$`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_pair_matrix_v2_identity
    ON pair_matrix_v2 (base_asset_id, quote, COALESCE(quote_asset_id, ''))`);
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
      for (const plan of planValuesInsertChunks(clean.length, 13, 500)) {
        const chunk = clean.slice(plan.start, plan.end);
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
      for (const plan of planValuesInsertChunks(legacyRows.length, 9, 500)) {
        const chunk = legacyRows.slice(plan.start, plan.end);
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
      // CT-08: array/UNNEST bulk binds one param per column (5 / 2), never
      // rows x width. The old 25,000-row VALUES chunk needed 100,000 bind
      // params, above PostgreSQL's 65,535 ceiling, so large syncs failed.
      let pairs = 0;
      for (const plan of planArrayInsertChunks(candidates.length, 5)) {
        const chunk = candidates.slice(plan.start, plan.end);
        // Persist the quote leg's exact asset identity computed by
        // catalogPairCandidates (same-network/native, unambiguous only).
        // It was previously discarded as NULL, so every stored pair lost
        // its quote identity and collapsed back to symbol-only. Ambiguous
        // quotes stay NULL + unverified, never guessed.
        await client.query(
          `INSERT INTO pair_matrix_v2 (base_asset_id,base,base_network,quote_asset_id,quote,classification,executable,identity_verified,settlement_verified)
           SELECT base_asset_id, base, base_network, quote_asset_id, quote,
                  'generated_candidate', false, false, false
           FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
             AS t(base_asset_id, base, base_network, quote_asset_id, quote)
           ON CONFLICT DO NOTHING`,
          [chunk.map(c => c.baseAssetId), chunk.map(c => c.baseSymbol),
           chunk.map(c => c.baseNetwork), chunk.map(c => c.quoteAssetId),
           chunk.map(c => c.quoteSymbol)]);
        pairs += chunk.length;
      }
      for (const plan of planArrayInsertChunks(legacyPairs.length, 2)) {
        const chunk = legacyPairs.slice(plan.start, plan.end);
        await client.query(
          `INSERT INTO pair_matrix (base, quote)
           SELECT base, quote FROM UNNEST($1::text[], $2::text[]) AS t(base, quote)
           ON CONFLICT DO NOTHING`,
          [chunk.map(([b]) => b), chunk.map(([, q]) => q)]);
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
