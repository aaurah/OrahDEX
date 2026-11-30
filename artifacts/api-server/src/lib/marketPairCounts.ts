import { db } from "@workspace/db";
import { marketsTable } from "@workspace/db/schema";
import { and, inArray, ne, or, sql } from "drizzle-orm";

export const EXCHANGE_MARKET_TYPES = ["spot", "futures", "perpetual"] as const;

/**
 * Shared scope for configured exchange markets. Provider/catalog rows and
 * synthetic spot pairs quoted in BASE are not exchange pairs.
 */
export function exchangeMarketScope() {
  return and(
    inArray(marketsTable.type, EXCHANGE_MARKET_TYPES),
    or(ne(marketsTable.type, "spot"), ne(marketsTable.quoteAsset, "BASE")),
  );
}

/**
 * Count configured native exchange markets without including external swap
 * provider listings. Active means both enabled and marked active.
 */
export async function getExchangePairCounts(): Promise<{ active: number; total: number }> {
  const [row] = await db
    .select({
      active: sql<number>`count(*) filter (
        where ${marketsTable.enabled} = true
          and ${marketsTable.status} = 'active'
      )::int`,
      total: sql<number>`count(*)::int`,
    })
    .from(marketsTable)
    .where(exchangeMarketScope());

  return {
    active: Number(row?.active ?? 0),
    total: Number(row?.total ?? 0),
  };
}
