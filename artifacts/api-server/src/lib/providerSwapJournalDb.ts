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
import { leRequest, AFFILIATE_ID } from "./lePriceCache.js";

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

async function createLetsExchange(args: Record<string, unknown>) {
  const body: Record<string, unknown> = {
    float: false,
    coin_from: String(args.from),
    coin_to: String(args.to),
    network_from: String(args.networkFrom),
    network_to: String(args.networkTo),
    deposit_amount: Number(args.amount),
    withdrawal: String(args.address),
    withdrawal_extra_id: "",
    affiliate_id: AFFILIATE_ID,
  };
  if (args.refundAddress) body["return"] = String(args.refundAddress);
  if (args.rateId) body["rate_id"] = String(args.rateId);
  const { ok, data, status } = await leRequest("/v1/transaction", "POST", body);
  const d = (data ?? {}) as Record<string, unknown>;
  if (!ok || !d.transaction_id || !d.deposit) {
    return {
      ok: false as const,
      error: typeof d.error === "string" ? d.error : `LetsExchange HTTP ${status}`,
      status,
    };
  }
  return {
    ok: true as const,
    exchange: {
      id: String(d.transaction_id),
      depositAddress: String(d.deposit),
      depositExtraId: d.deposit_extra_id ? String(d.deposit_extra_id) : null,
      estimatedAmount: d.withdrawal_amount == null ? null : Number(d.withdrawal_amount),
    },
  };
}

async function getLetsExchangeStatus(id: string) {
  const { ok, data } = await leRequest(`/v1/transaction/${encodeURIComponent(id)}`);
  if (!ok || !data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  return { status: String(d.status ?? "unknown") };
}

export const providerSwapAdapters = createProviderSwapAdapters({
  letsexchange: { create: createLetsExchange, status: getLetsExchangeStatus },
});

/** F3 fresh server quote: fixed-rate info call, rate_id bound to create. */
export async function quoteLetsExchangeForSwap(value: {
  coinFrom: string; coinTo: string; networkFrom: string; networkTo: string; amount: number;
}) {
  const { ok, data } = await leRequest("/v1/info", "POST", {
    from: value.coinFrom, to: value.coinTo,
    network_from: value.networkFrom, network_to: value.networkTo,
    amount: value.amount, affiliate_id: AFFILIATE_ID, float: false,
  }, 8_000);
  if (!ok || !data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const expRaw = d.rate_id_expired_at;
  const expiresAt = typeof expRaw === "number" ? expRaw
    : typeof expRaw === "string" ? Date.parse(expRaw) : NaN;
  return {
    estimatedOutput: Number(d.estimated_to ?? d.to_amount),
    minAmount: d.min_amount == null ? NaN : Number(d.min_amount),
    maxAmount: d.max_amount == null ? NaN : Number(d.max_amount),
    rateId: d.rate_id ? String(d.rate_id) : null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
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
