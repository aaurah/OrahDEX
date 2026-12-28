/**
 * providerSwapJournalDb.ts — durable journal store + live venue clients for
 * providerSwapJournal.mjs. Wiring only: execution stays hard-gated OFF in
 * spotTradingFlags.mjs, so no provider create call can happen until a
 * follow-up flips that decision after key verification and re-audit.
 * API keys are referenced by name only; values are read inside each venue
 * client module, never here.
 */
import { db } from "@workspace/db";
import { providerSwapIntentsTable } from "@workspace/db/schema";
import { eq, and, gte, ne, sql } from "drizzle-orm";
import {
  createJournalProviderSwapStore,
  createProviderSwapAdapters,
  type ProviderSwapJournalRow,
} from "./providerSwapJournal.mjs";
import { createSsExchangePair, getSsExchange, quoteFromSSPair } from "./simpleswap.js";
import { simpleSwapTicker } from "./providerSwapExecution.mjs";

export const providerSwapJournalStore = createJournalProviderSwapStore({
  async insert(row: ProviderSwapJournalRow): Promise<boolean> {
    const inserted = await db
      .insert(providerSwapIntentsTable)
      .values(row)
      .onConflictDoNothing({ target: providerSwapIntentsTable.idempotencyKey })
      .returning({ idempotencyKey: providerSwapIntentsTable.idempotencyKey });
    return inserted.length > 0;
  },
  async selectByKey(key: string) {
    const rows = await db
      .select()
      .from(providerSwapIntentsTable)
      .where(eq(providerSwapIntentsTable.idempotencyKey, key))
      .limit(1);
    return rows[0] ?? null;
  },
  async updateByKey(key: string, patch: Partial<ProviderSwapJournalRow>): Promise<void> {
    await db
      .update(providerSwapIntentsTable)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(providerSwapIntentsTable.idempotencyKey, key));
  },
});

async function createSimpleSwap(args: Record<string, unknown>) {
  const tickerFrom = simpleSwapTicker(args.from, args.networkFrom);
  const tickerTo = simpleSwapTicker(args.to, args.networkTo);
  if (!tickerFrom || !tickerTo || !args.refundAddress) {
    return { ok: false as const, error: "Exact SimpleSwap ticker/refund binding unavailable", status: 422 };
  }
  const result = await createSsExchangePair({
    from: String(args.from), to: String(args.to), amount: Number(args.amount),
    address: String(args.address), refundAddress: String(args.refundAddress),
    providerTickerFrom: tickerFrom, providerTickerTo: tickerTo,
  });
  if (!result.ok) {
    // No HTTP status + request may have reached provider = unknown outcome.
    return { ok: false as const, error: result.error,
      status: result.status > 0 ? result.status : (result.requestMayHaveReachedProvider ? 502 : 422) };
  }
  return {
    ok: true as const,
    exchange: {
      id: result.exchange.id,
      depositAddress: result.exchange.depositAddress,
      depositExtraId: result.exchange.depositExtraId,
      estimatedAmount: result.exchange.withdrawalAmount == null
        ? null : Number(result.exchange.withdrawalAmount),
    },
  };
}

async function getSimpleSwapStatus(id: string) {
  const live = await getSsExchange(id);
  return live ? { status: live.status || "unknown" } : null;
}

export const providerSwapAdapters = createProviderSwapAdapters({
  simpleswap: { create: createSimpleSwap, status: getSimpleSwapStatus },
});

/** F3 fresh server re-quote via exact SimpleSwap tickers (floating rate). */
export async function quoteSimpleSwapForSwap(value: {
  coinFrom: string; coinTo: string; networkFrom: string; networkTo: string; amount: number;
}) {
  const tickerFrom = simpleSwapTicker(value.coinFrom, value.networkFrom);
  const tickerTo = simpleSwapTicker(value.coinTo, value.networkTo);
  if (!tickerFrom || !tickerTo) return null;
  const q = await quoteFromSSPair(value.coinFrom, value.coinTo, value.amount,
    { from: tickerFrom, to: tickerTo });
  if (!q) return null;
  return {
    estimatedOutput: q.estimatedAmount,
    minAmount: q.minAmount ?? NaN,
    maxAmount: q.maxAmount ?? NaN,
    rateId: null,
    expiresAt: Date.now() + 60_000,
  };
}

/** F5 daily aggregate (USD, last 24h, excluding definite failures). */
export async function providerSwapDailyUsdUsed(ownerWallet: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await db
    .select({ total: sql<string>`coalesce(sum(${providerSwapIntentsTable.amountUsd}), 0)` })
    .from(providerSwapIntentsTable)
    .where(and(
      eq(providerSwapIntentsTable.ownerWallet, ownerWallet.toLowerCase()),
      gte(providerSwapIntentsTable.createdAt, since),
      ne(providerSwapIntentsTable.state, "failed_definite"),
    ));
  return Number(rows[0]?.total ?? 0);
}
