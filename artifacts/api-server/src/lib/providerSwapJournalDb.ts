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
import { eq } from "drizzle-orm";
import {
  createJournalProviderSwapStore,
  createProviderSwapAdapters,
  type ProviderSwapJournalRow,
} from "./providerSwapJournal.mjs";
import { createCNExchange, getCNExchange } from "./changenow.js";
import { createSXExchange, getSXExchange } from "./stealthex.js";
import { createChangellyExchange, getChangellyExchange } from "./changelly.js";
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
  changenow: {
    create: (args) => createCNExchange(args as Parameters<typeof createCNExchange>[0]),
    status: getCNExchange,
  },
  stealthex: {
    create: (args) => createSXExchange(args as Parameters<typeof createSXExchange>[0]),
    status: getSXExchange,
  },
  changelly: {
    create: (args) => createChangellyExchange(args as Parameters<typeof createChangellyExchange>[0]),
    status: getChangellyExchange,
  },
});
