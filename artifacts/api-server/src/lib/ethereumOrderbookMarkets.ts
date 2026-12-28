import { and, eq, gt, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import { marketsTable } from "@workspace/db/schema";
import { NATIVE_SYMBOLS, TOKEN_REGISTRY } from "./tokenRegistry.js";
import {
  supportsEthereumOrderbookPair,
  verifyEthereumOrderbookAsset,
  type EvmReadClient,
} from "./evmOrderbookEscrow.js";
import { WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST } from "./spotTradingFlags.mjs";

const ETHEREUM_CHAIN_ID = 1;
const PAIR_CACHE_TTL_MS = 30_000;
// Bridge-to-escrow promotion stays explicit via the shared allowlist in
// spotTradingFlags.mjs; provider catalogs are not wholesale converted
// into order-book markets.
const ELIGIBLE_MARKET_TYPES = ["spot", "simpleswap", "letsexchange"] as const;
const ethereumAssets = [
  NATIVE_SYMBOLS[ETHEREUM_CHAIN_ID],
  ...Object.entries(TOKEN_REGISTRY[ETHEREUM_CHAIN_ID] ?? {})
    .filter(([, token]) => token.decimals === 18)
    .map(([symbol]) => symbol),
].filter((symbol): symbol is string => Boolean(symbol));

const ethereumPairSymbols = ethereumAssets.flatMap(base =>
  ethereumAssets
    .filter(quote => quote !== base)
    .map(quote => `${base}/${quote}`),
);

let pairCache: { expiresAt: number; pairs: string[] } | null = null;
let pairLoad: Promise<string[]> | null = null;

async function loadActiveEthereumOrderbookPairs(client?: EvmReadClient): Promise<string[]> {
  const rows = await db
    .select({
      symbol: marketsTable.symbol,
      baseAsset: marketsTable.baseAsset,
      quoteAsset: marketsTable.quoteAsset,
      type: marketsTable.type,
    })
    .from(marketsTable)
    .where(and(
      inArray(marketsTable.symbol, ethereumPairSymbols),
      inArray(marketsTable.type, [...ELIGIBLE_MARKET_TYPES]),
      eq(marketsTable.status, "active"),
      eq(marketsTable.enabled, true),
      gt(marketsTable.lastPrice, "0"),
    ));

  const candidates = rows
    .filter(row =>
      (row.type === "spot" || WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST.has(row.symbol.toUpperCase())) &&
      supportsEthereumOrderbookPair(row.baseAsset, row.quoteAsset)
    );

  const assets = [...new Set(candidates.flatMap(row => [row.baseAsset, row.quoteAsset]))];
  const verifiedAssets = new Set<string>();
  for (let offset = 0; offset < assets.length; offset += 6) {
    const chunk = assets.slice(offset, offset + 6);
    const results = await Promise.all(chunk.map(async asset => ({
      asset,
      verified: await verifyEthereumOrderbookAsset(asset, client),
    })));
    for (const result of results) {
      if (result.verified) verifiedAssets.add(result.asset.toUpperCase());
    }
  }

  return candidates
    .filter(row =>
      verifiedAssets.has(row.baseAsset.toUpperCase()) &&
      verifiedAssets.has(row.quoteAsset.toUpperCase())
    )
    .map(row => row.symbol.toUpperCase())
    .sort();
}

/** Active, priced spot pairs backed by registered 18-decimal Ethereum assets. */
export async function getActiveEthereumOrderbookPairs(client?: EvmReadClient): Promise<string[]> {
  // Public-pool discovery (RPC-09) neither reads nor populates the
  // settlement pair cache: its asset verification ran on public
  // infrastructure, not the settlement endpoint.
  if (client) return loadActiveEthereumOrderbookPairs(client);
  if (pairCache && pairCache.expiresAt > Date.now()) return pairCache.pairs;
  if (pairLoad) return pairLoad;

  pairLoad = loadActiveEthereumOrderbookPairs()
    .then(pairs => {
      pairCache = { expiresAt: Date.now() + PAIR_CACHE_TTL_MS, pairs };
      return pairs;
    })
    .finally(() => {
      pairLoad = null;
    });

  return pairLoad;
}

/** Re-check one pair against the database at order-submission time. */
export async function isActiveEthereumOrderbookPair(symbol: string): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  const [base, quote] = normalized.split("/");
  if (!base || !quote || !supportsEthereumOrderbookPair(base, quote)) return false;

  const [row] = await db
    .select({
      symbol: marketsTable.symbol,
      baseAsset: marketsTable.baseAsset,
      quoteAsset: marketsTable.quoteAsset,
      type: marketsTable.type,
    })
    .from(marketsTable)
    .where(and(
      eq(marketsTable.symbol, normalized),
      inArray(marketsTable.type, [...ELIGIBLE_MARKET_TYPES]),
      eq(marketsTable.status, "active"),
      eq(marketsTable.enabled, true),
      gt(marketsTable.lastPrice, "0"),
    ))
    .limit(1);

  const assetsVerified = row
    ? await Promise.all([
        verifyEthereumOrderbookAsset(row.baseAsset),
        verifyEthereumOrderbookAsset(row.quoteAsset),
      ]).then(results => results.every(Boolean))
    : false;

  return Boolean(
    row &&
    (row.type === "spot" || WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST.has(row.symbol.toUpperCase())) &&
    row.baseAsset.toUpperCase() === base &&
    row.quoteAsset.toUpperCase() === quote &&
    supportsEthereumOrderbookPair(row.baseAsset, row.quoteAsset) &&
    assetsVerified,
  );
}
