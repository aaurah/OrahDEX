/**
 * catalog.ts — persisted discovery catalog + generated pair candidates.
 * Symbols are display metadata only; assetId carries provider
 * ticker+network(+contract). Nothing here is identity-verified or
 * executable, and prices are observed references or explicit null —
 * never a fabricated zero or a nominal peg dressed as a market price.
 */
import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import { fetchMarketUsdPrices } from "../lib/priceUpdater.js";
import { pickUsdPrice, withTimeout } from "../lib/catalogUsdSync.mjs";
import { getCatalogStatus, triggerCatalogSync } from "../lib/catalogSync.js";
import { catalogStats } from "../lib/auditGaps.mjs";
import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Manual sync is an internal/operator action authenticated by a dedicated
 * header token (CATALOG_SYNC_TOKEN), never the admin cookie — so no CSRF
 * surface. Fail closed when the token name is not configured.
 */
function requireCatalogSyncToken(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.CATALOG_SYNC_TOKEN ?? "";
  const supplied = req.header("x-catalog-sync-token") ?? "";
  const digest = (v: string) => createHash("sha256").update(v).digest();
  if (!expected || !supplied || !timingSafeEqual(digest(supplied), digest(expected))) {
    res.status(401).json({ error: "Catalog sync authorization required." });
    return;
  }
  next();
}

const router: IRouter = Router();

router.get("/catalog/stats", async (_req, res) => {
  try {
    const [c, p] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS n FROM coin_catalog_v2`).catch(() =>
        pool.query(`SELECT COUNT(*)::int AS n FROM coin_catalog`)),
      pool.query(`SELECT COUNT(*)::int AS n FROM pair_matrix_v2`).catch(() =>
        pool.query(`SELECT COUNT(*)::int AS n FROM pair_matrix`)),
    ]);
    res.json({
      ...catalogStats({ coins: c.rows[0].n, pairs: p.rows[0].n, ...getCatalogStatus() }),
      pairClassification: "generated_candidate",
      executablePairs: 0,
      identityVerified: false,
      settlementVerified: false,
    });
  } catch { res.status(500).json({ error: "stats failed" }); }
});

// Manual refresh consumes provider quota + DB writes: token-only, and the
// sync itself enforces a cooldown + cross-process advisory lock.
router.post("/catalog/sync", requireCatalogSyncToken, async (_req, res) => {
  const result = await triggerCatalogSync();
  res.status(result.started ? 202 : 429).json({ ...result, ...getCatalogStatus() });
});

router.get("/catalog/coins", async (req, res) => {
  const search = String(req.query.search ?? "").trim().toUpperCase();
  const limit  = Math.min(parseInt(String(req.query.limit ?? "50"), 10) || 50, 200);
  try {
    const cols = `asset_id AS "assetId", provider_ticker AS "providerTicker",
      contract_address AS "contractAddress", identity_status AS "identityStatus",
      settlement_verified AS "settlementVerified",
      symbol, name, network, network_name, image, has_extra_id, min_amount, max_amount`;
    const r = search
      ? await pool.query(`SELECT ${cols} FROM coin_catalog_v2
                          WHERE symbol LIKE $1 OR upper(name) LIKE $1 ORDER BY symbol, asset_id LIMIT $2`, [`${search}%`, limit])
      : await pool.query(`SELECT ${cols} FROM coin_catalog_v2 ORDER BY symbol, asset_id LIMIT $1`, [limit]);
    res.json(r.rows);
  } catch { res.status(500).json({ error: "coin search failed" }); }
});

router.get("/catalog/pairs", async (req, res) => {
  const base   = String(req.query.base ?? "").trim().toUpperCase();
  const quote  = String(req.query.quote ?? "").trim().toUpperCase();
  const search = String(req.query.search ?? "").trim().toUpperCase();
  const limit  = Math.min(parseInt(String(req.query.limit ?? "500"), 10) || 500, 5000);
  const offset = Math.max(parseInt(String(req.query.offset ?? "0"), 10) || 0, 0);
  if (!base && !quote && !search) return res.status(400).json({ error: "provide base=, quote=, or search=" });

  const market = await withTimeout(fetchMarketUsdPrices(), 4_000, "USD reference fetch")
    .catch(() => ({} as Record<string, { usd: number }>));
  // CT-11: no fresh asOf here — each cached entry carries its own
  // observedAt/source; pickUsdPrice preserves it and marks stale/nominal.
  // Observed prices only for display cross-rates; symbol-keyed references
  // are labelled as such and never settlement/collateral evidence.
  const usdOf = (sym: string) =>
    pickUsdPrice(sym, [{ source: "gate/coingecko", prices: market }], { allowNominal: false });

  try {
    let where = "", args: unknown[] = [];
    if (base)   { where = `WHERE base = $1`;  args = [base]; }
    else if (quote) { where = `WHERE quote = $1`; args = [quote]; }
    else        { where = `WHERE base LIKE $1 OR quote LIKE $1`; args = [search]; }
    const r = await pool.query(
      `SELECT base_asset_id, base, base_network, quote_asset_id, quote,
              classification, executable, identity_verified, settlement_verified
       FROM pair_matrix_v2 ${where} ORDER BY base, quote, base_asset_id LIMIT ${limit} OFFSET ${offset}`, args);
    const rows = r.rows.map((row: Record<string, unknown>) => {
      const b = String(row.base), q = String(row.quote);
      const baseRef = usdOf(b), quoteRef = usdOf(q);
      return {
        symbol: `${b}-${q}`, baseAsset: b, quoteAsset: q,
        baseAssetId: row.base_asset_id, baseNetwork: row.base_network,
        quoteAssetId: row.quote_asset_id,
        classification: row.classification ?? "generated_candidate",
        executable: false, identityVerified: false, settlementVerified: false,
        lastPrice: baseRef && quoteRef ? +(baseRef.price / quoteRef.price) : null,
        priceReference: baseRef && quoteRef ? {
          source: baseRef.source, quoteSource: quoteRef.source,
          stale: baseRef.stale || quoteRef.stale,
          ageMs: Math.max(baseRef.ageMs ?? 0, quoteRef.ageMs ?? 0),
          // Oldest leg governs: never fresher than its stalest input.
          observedAt: Math.min(baseRef.observedAt ?? Infinity, quoteRef.observedAt ?? Infinity) === Infinity
            ? null : Math.min(baseRef.observedAt ?? Infinity, quoteRef.observedAt ?? Infinity),
          nominal: baseRef.nominal || quoteRef.nominal,
          observed: baseRef.observed && quoteRef.observed,
          symbolKeyed: true, settlementEvidence: false,
        } : null,
        priceChangePercent24h: null, volume: null,
      };
    });
    res.json(rows);
  } catch { res.status(500).json({ error: "pair query failed" }); }
});

export default router;
