/**
 * tokens.ts — API routes for GitHub-sourced token metadata
 *
 * GET /api/tokens                     → list all known symbols (paginated)
 * GET /api/tokens/official            → official OrahDEX coins (display only)
 * GET /api/tokens/logo/:symbol        → 302 redirect to best logo URL
 * GET /api/tokens/metadata/:symbol    → JSON { symbol, logoUrl, chains }
 */

import { Router } from "express";
import { pool } from "@workspace/db";
import { getCachedLogoUrl, getCachedTokenMeta, getAllCachedSymbols, nativeLogoUrl } from "../services/githubTokenSeeder.js";
import { logger } from "../lib/logger.js";
import { listOfficialCoins, OFFICIAL_COINS_DISCLAIMER } from "../lib/officialCoins.mjs";
import { ZORA_SWAP_ROUTING_ENABLED } from "../lib/zoraSwap.mjs";
import { tokenAssetId, canonicalContractAddress } from "../lib/catalogUsdSync.mjs";
import { parseMarketPagination } from "../lib/marketCatalogTruth.mjs";

const router = Router();
const TRUSTED_LOGO_HOSTS = new Set([
  "raw.githubusercontent.com",
  "assets.coingecko.com",
  "static.coinpaprika.com",
  "assets.uniswap.org",
  "gateway.pinata.cloud",
  "ipfs.io",
  "cloudflare-ipfs.com",
]);

function trustedLogoUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:"
      || !TRUSTED_LOGO_HOSTS.has(url.hostname)
      || url.username
      || url.password
      || url.port
    ) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/* ── GET /api/tokens/official ───────────────────────────────────────────────
 * Official OrahDEX coins (Solana mint + Base/Zora coins), display and
 * external-link only: not tradable, depositable or creditable here.
 * Static registry — no DB, no price, no ledger involvement. */
router.get("/tokens/official", (_req, res) => {
  res.set("Cache-Control", "public, max-age=3600");
  res.json({
    coins: listOfficialCoins(),
    disclaimer: OFFICIAL_COINS_DISCLAIMER,
    tradableOnOrahdex: false,
  });
});

/* ── POST /api/tokens/official/zora-swap/quote ─────────────────────────────
 * Gated Zora swap routing with trade-referral hookData. HARD-DISABLED:
 * refuses before any validation/quote/build while
 * ZORA_SWAP_ROUTING_ENABLED is false (hardcoded, not an env flag).
 * Enabling needs Universal Router encoding + simulation + re-audit. */
router.post("/tokens/official/zora-swap/quote", (_req, res) => {
  if (!ZORA_SWAP_ROUTING_ENABLED) {
    return void res.status(503).json({
      code: "ZORA_SWAP_DISABLED",
      error: "Zora swap routing is disabled pending audit and staged enablement.",
    });
  }
  return void res.status(503).json({ code: "ZORA_SWAP_DISABLED", error: "Not implemented." });
});

/* ── GET /api/tokens/logo/:symbol ───────────────────────────────────────────
 * Symbol-only lookup is display metadata. With ?chainId=&address= the logo
 * is resolved for that exact chain+contract asset (CT-10); same-symbol
 * contracts never share an identity through this route. */
router.get("/tokens/logo/:symbol", async (req, res) => {
  const sym = (req.params.symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!sym) return void res.status(400).json({ error: "Invalid symbol" });
  const chainId = parseInt(String(req.query.chainId ?? ""), 10);
  const address = canonicalContractAddress(null, String(req.query.address ?? ""));
  if (Number.isInteger(chainId) && address) {
    try {
      const { rows } = await pool.query<{ logo_url: string | null }>(
        `SELECT logo_url FROM github_tokens
         WHERE symbol = $1 AND chain_id = $2 AND lower(address) = lower($3) LIMIT 1`,
        [sym, chainId, address],
      );
      const url = trustedLogoUrl(rows[0]?.logo_url);
      if (!url) return void res.status(404).json({ error: "Logo not found for asset", assetId: tokenAssetId(chainId, address) });
      res.set("Cache-Control", "public, max-age=86400");
      res.set("X-Token-Identity", "chain-contract");
      return void res.redirect(302, url);
    } catch {
      return void res.status(500).json({ error: "Lookup failed" });
    }
  }
  const url = trustedLogoUrl(getCachedLogoUrl(sym));
  if (url) {
    res.set("Cache-Control", "public, max-age=86400"); // 24 h browser cache
    res.set("X-Token-Identity", "symbol-display-only");
    return void res.redirect(302, url);
  }
  logger.warn({ symbol: sym }, "Token logo URL was missing or outside the trusted image host allowlist");
  res.status(404).json({ error: "Logo not found" });
});

/* ── GET /api/tokens/metadata/:symbol ──────────────────────────────────────
 * CT-10: every chain+contract row is a distinct asset. `assets` preserves
 * all of them (incl. same symbol+chain, different contract); `chains` is a
 * compat view that flags ambiguity instead of silently overwriting.
 * Optional ?chainId=&address= selects one exact asset. */
router.get("/tokens/metadata/:symbol", async (req, res) => {
  const sym = (req.params.symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!sym) return void res.status(400).json({ error: "Invalid symbol" });
  const chainId = parseInt(String(req.query.chainId ?? ""), 10);
  const address = canonicalContractAddress(null, String(req.query.address ?? ""));

  try {
    const exact = Number.isInteger(chainId) && Boolean(address);
    const { rows } = await pool.query<{
      chain_id: number; address: string; decimals: number; logo_url: string | null; name: string;
    }>(
      exact
        ? `SELECT chain_id, address, decimals, logo_url, name
           FROM github_tokens WHERE symbol = $1 AND chain_id = $2 AND lower(address) = lower($3)
           ORDER BY chain_id, address`
        : `SELECT chain_id, address, decimals, logo_url, name
           FROM github_tokens WHERE symbol = $1 ORDER BY chain_id, address`,
      exact ? [sym, chainId, address] : [sym],
    );

    const assets = rows.map(r => ({
      assetId: tokenAssetId(r.chain_id, r.address),
      chainId: r.chain_id,
      address: canonicalContractAddress(null, r.address),
      decimals: r.decimals,
      name: r.name ?? sym,
      logoUrl: trustedLogoUrl(r.logo_url),
      identityStatus: "chain_contract_unverified",
      settlementVerified: false,
    }));
    const chains: Record<number, {
      address: string; decimals: number; addresses: string[]; assetIds: (string | null)[]; ambiguous: boolean;
    }> = {};
    for (const a of assets) {
      const entry = chains[a.chainId] ??= {
        address: a.address as string, decimals: a.decimals, addresses: [], assetIds: [], ambiguous: false,
      };
      entry.addresses.push(a.address as string);
      entry.assetIds.push(a.assetId);
      entry.ambiguous = entry.addresses.length > 1;
    }
    const logoUrl = trustedLogoUrl(getCachedLogoUrl(sym) ?? rows.find(r => r.logo_url)?.logo_url);

    res.json({
      symbol:  sym,
      name:    rows[0]?.name ?? sym,
      logoUrl,
      nativeLogo: trustedLogoUrl(nativeLogoUrl(sym)),
      assets,
      chains,
    });
  } catch (err) {
    logger.warn({ err, sym }, "Token metadata lookup failed");
    res.status(500).json({ error: "Lookup failed" });
  }
});

/* ── GET /api/tokens ─────────────────────────────────────────────────────── */
router.get("/tokens", async (req, res) => {
  const page  = Math.max(1, Math.min(10000, parseInt(req.query.page  as string) || 1));
  const { limit } = parseMarketPagination(
    req.query as Record<string, unknown>, { defaultLimit: 100, maxLimit: 200 });
  const q     = (req.query.q as string ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

  try {
    const offset = (page - 1) * limit;
    const params: any[] = [];
    let where = "";
    if (q) { params.push(`${q}%`); where = `WHERE symbol LIKE $1`; }
    const count = await pool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM github_tokens ${where}`, params);
    params.push(limit, offset);

    const { rows } = await pool.query<{
      symbol: string; name: string; logo_url: string | null;
      chain_id: number; address: string; decimals: number;
    }>(
      // CT-10: one row per chain+contract asset; symbol-distinct
      // selection collapsed same-symbol contracts into one identity.
      `SELECT symbol, name, logo_url, chain_id, address, decimals
       FROM github_tokens ${where}
       ORDER BY symbol, chain_id, address
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    res.setHeader("X-Total-Count", String(count.rows[0]?.n ?? 0));
    res.json({
      page, limit, total: count.rows[0]?.n ?? 0,
      tokens: rows.map(r => ({
        assetId:  tokenAssetId(r.chain_id, r.address),
        symbol:   r.symbol,
        name:     r.name,
        logoUrl:  trustedLogoUrl(r.logo_url) ?? trustedLogoUrl(nativeLogoUrl(r.symbol)),
        chainId:  r.chain_id,
        address:  canonicalContractAddress(null, r.address),
        decimals: r.decimals,
        identityStatus: "chain_contract_unverified",
        identityVerified: false, catalogListed: true,
        providerRouteVerified: false, executionReady: false,
        settlementVerified: false,
      })),
    });
  } catch (err) {
    logger.warn({ err }, "Token list failed");
    res.status(500).json({ error: "Token list failed" });
  }
});

export default router;
