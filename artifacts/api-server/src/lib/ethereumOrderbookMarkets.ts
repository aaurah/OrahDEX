import { and, eq, gt, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import { marketsTable } from "@workspace/db/schema";
import { NATIVE_SYMBOLS, TOKEN_REGISTRY } from "./tokenRegistry.js";
import { supportsEthereumOrderbookPair } from "./evmOrderbookEscrow.js";

const ETHEREUM_CHAIN_ID = 1;
const PAIR_CACHE_TTL_MS = 30_000;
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

async function loadActiveEthereumOrderbookPairs(): Promise<string[]> {
  const rows = await db
    .select({
      symbol: marketsTable.symbol,
      baseAsset: marketsTable.baseAsset,
      quoteAsset: marketsTable.quoteAsset,
    })
    .from(marketsTable)
    .where(and(
      inArray(marketsTable.symbol, ethereumPairSymbols),
      eq(marketsTable.type, "spot"),
      eq(marketsTable.status, "active"),
      eq(marketsTable.enabled, true),
      gt(marketsTable.lastPrice, "0"),
    ));

  return rows
    .filter(row => supportsEthereumOrderbookPair(row.baseAsset, row.quoteAsset))
    .map(row => row.symbol.toUpperCase())
    .sort();
}

/** Active, priced spot pairs backed by registered 18-decimal Ethereum assets. */
export async function getActiveEthereumOrderbookPairs(): Promise<string[]> {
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
    })
    .from(marketsTable)
    .where(and(
      eq(marketsTable.symbol, normalized),
      eq(marketsTable.type, "spot"),
      eq(marketsTable.status, "active"),
      eq(marketsTable.enabled, true),
      gt(marketsTable.lastPrice, "0"),
    ))
    .limit(1);

  return Boolean(
    row &&
    row.baseAsset.toUpperCase() === base &&
    row.quoteAsset.toUpperCase() === quote &&
    supportsEthereumOrderbookPair(row.baseAsset, row.quoteAsset),
  );
}
