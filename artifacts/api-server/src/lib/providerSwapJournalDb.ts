/**
 * providerSwapJournalDb.ts — durable journal store + live venue clients for
 * providerSwapJournal.mjs. Wiring only: execution stays hard-gated OFF in
 * spotTradingFlags.mjs, so no provider create call can happen until a
 * follow-up flips that decision after key verification and re-audit.
 * API keys are referenced by name only; values are read inside each venue
 * client module, never here.
 */
import { db, pool } from "@workspace/db";
import { providerSwapIntentsTable } from "@workspace/db/schema";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import {
  createJournalProviderSwapStore,
  createProviderSwapAdapters,
  type ProviderSwapJournalRow,
} from "./providerSwapJournal.mjs";
import { createSsExchangePair, getSsExchange, quoteFromSSPair } from "./simpleswap.js";
import { providerSwapJournalSchemaDiagnostic } from "./providerSwapPreflight.mjs";
import { providerSwapExecutionDecision } from "./spotTradingFlags.mjs";
import { simpleSwapTicker, venueTicker, venueNetwork, providerAssetIdentity } from "./providerSwapExecution.mjs";
import { createCNExchange, getCNExchange, quoteFromCN } from "./changenow.js";
import { createChangellyExchange, getChangellyExchange, quoteFromChangelly } from "./changelly.js";

export const providerSwapJournalStore = createJournalProviderSwapStore({
  async insert(row: ProviderSwapJournalRow): Promise<boolean> {
    const inserted = await db
      .insert(providerSwapIntentsTable)
      .values(row)
      .onConflictDoNothing({ target: providerSwapIntentsTable.idempotencyKey })
      .returning({ idempotencyKey: providerSwapIntentsTable.idempotencyKey });
    return inserted.length > 0;
  },
  // PS-02: atomic daily-cap reservation. Per-owner advisory xact lock
  // serializes sum-check + insert; pending/unknown rows count as exposure
  // (only failed_definite excluded). Duplicate key reports duplicate.
  async reserve(row: ProviderSwapJournalRow, cap: {
    ownerWallet: string; amountUsd: number | null; maxDailyUsd: number | null; now: number;
  }): Promise<{ inserted: boolean; reason?: string }> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${cap.ownerWallet}, 0))`);
      const existing = await tx.select({ k: providerSwapIntentsTable.idempotencyKey })
        .from(providerSwapIntentsTable)
        .where(eq(providerSwapIntentsTable.idempotencyKey, row.idempotencyKey)).limit(1);
      if (existing.length) return { inserted: false, reason: "duplicate" };
      if (cap.maxDailyUsd != null) {
        const since = new Date(cap.now - 24 * 60 * 60 * 1000);
        // PS-R03/PS-R09: rolling daily cap AND outstanding unsettled cap
        // (pending/unknown/created never age out until terminal).
        const rows = await tx
          .select({
            total: sql<string>`coalesce(sum(${providerSwapIntentsTable.amountUsd}) filter (where ${providerSwapIntentsTable.createdAt} >= ${since} and ${providerSwapIntentsTable.state} <> 'failed_definite'), 0)`,
            outstanding: sql<string>`coalesce(sum(${providerSwapIntentsTable.amountUsd}) filter (where ${providerSwapIntentsTable.state} not in ('failed_definite','terminal_settled','terminal_failed')), 0)`,
          })
          .from(providerSwapIntentsTable)
          .where(eq(providerSwapIntentsTable.ownerWallet, cap.ownerWallet));
        const used = Math.max(Number(rows[0]?.total ?? 0), Number(rows[0]?.outstanding ?? 0));
        if (used + Number(cap.amountUsd ?? 0) > Number(cap.maxDailyUsd)) {
          return { inserted: false, reason: "daily_cap" };
        }
      }
      const inserted = await tx.insert(providerSwapIntentsTable).values(row)
        .onConflictDoNothing({ target: providerSwapIntentsTable.idempotencyKey })
        .returning({ idempotencyKey: providerSwapIntentsTable.idempotencyKey });
      return inserted.length ? { inserted: true } : { inserted: false, reason: "duplicate" };
    });
  },
  // B1: any intent already claiming this settlement tx (either leg).
  async selectBySettlementTx(tx: string, excludeKey?: string) {
    const norm = (c: unknown) => sql`regexp_replace(lower(coalesce(${c}, '')), '^0x', '')`;
    const rows = await db.select().from(providerSwapIntentsTable)
      .where(sql`(${norm(providerSwapIntentsTable.payoutTx)} = regexp_replace(lower(${tx}), '^0x', '') and ${providerSwapIntentsTable.payoutTx} is not null or ${norm(providerSwapIntentsTable.refundTx)} = regexp_replace(lower(${tx}), '^0x', '') and ${providerSwapIntentsTable.refundTx} is not null) and (${excludeKey ?? null}::text is null or ${providerSwapIntentsTable.idempotencyKey} <> ${excludeKey ?? null})`)
      .limit(1);
    return rows[0] ?? null;
  },
  async selectByKey(key: string) {
    const rows = await db
      .select()
      .from(providerSwapIntentsTable)
      .where(eq(providerSwapIntentsTable.idempotencyKey, key))
      .limit(1);
    return rows[0] ?? null;
  },
  // R30 T2a atomic CAS: expected state (+ version = updatedAt ms, no
  // schema change) must still match or the update is a no-op returning
  // false — duplicate/concurrent terminal callbacks cannot overwrite
  // the winner cross-process. Version is matched as the 1ms range
  // [version, version+1) because Postgres timestamps carry microseconds
  // beyond the JS Date ms the journal version is derived from; the new
  // updatedAt is forced past the expected version so it always advances.
  async updateByKey(
    key: string,
    patch: Partial<ProviderSwapJournalRow>,
    expected?: { state?: string | null; version?: number | null },
  ): Promise<boolean> {
    const conditions = [eq(providerSwapIntentsTable.idempotencyKey, key)];
    if (expected?.state != null) {
      conditions.push(eq(providerSwapIntentsTable.state, expected.state));
    }
    let nextUpdatedAt = new Date();
    if (expected?.version != null) {
      conditions.push(
        gte(providerSwapIntentsTable.updatedAt, new Date(expected.version)),
        lt(providerSwapIntentsTable.updatedAt, new Date(expected.version + 1)),
      );
      if (nextUpdatedAt.getTime() <= expected.version) {
        nextUpdatedAt = new Date(expected.version + 1);
      }
    }
    const updated = await db
      .update(providerSwapIntentsTable)
      .set({ ...patch, updatedAt: nextUpdatedAt })
      .where(and(...conditions))
      .returning({ idempotencyKey: providerSwapIntentsTable.idempotencyKey });
    return updated.length > 0;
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
    fixed: true, rateId: args.rateId ? String(args.rateId) : undefined,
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
      binding: result.exchange.binding ?? null,
    },
  };
}

async function getSimpleSwapStatus(id: string) {
  const live = await getSsExchange(id);
  return live ? { ...live, status: live.status || "unknown" } : null;
}

async function createChangeNow(args: Record<string, unknown>) {
  const networkFrom = venueNetwork("changenow", args.from, args.networkFrom);
  const networkTo = venueNetwork("changenow", args.to, args.networkTo);
  if (!networkFrom || !networkTo || !args.refundAddress) {
    return { ok: false as const, error: "Exact ChangeNOW network/refund binding unavailable", status: 422 };
  }
  const result = await createCNExchange({
    from: String(args.from), to: String(args.to), amount: Number(args.amount),
    address: String(args.address), refundAddress: String(args.refundAddress),
    networkFrom, networkTo, rateId: args.rateId ? String(args.rateId) : undefined, fixed: true,
  });
  if (!result.ok) return { ok: false as const, error: result.error, status: result.status ?? 502 };
  return { ok: true as const, exchange: {
    id: result.exchange.id, depositAddress: result.exchange.depositAddress,
    depositExtraId: result.exchange.depositExtraId,
    estimatedAmount: result.exchange.estimatedAmount == null ? null : Number(result.exchange.estimatedAmount),
    binding: result.exchange.binding ?? null,
  } };
}

async function createChangelly(args: Record<string, unknown>) {
  const tickerFrom = venueTicker("changelly", args.from, args.networkFrom);
  const tickerTo = venueTicker("changelly", args.to, args.networkTo);
  if (!tickerFrom || !tickerTo || !args.refundAddress) {
    return { ok: false as const, error: "Exact Changelly ticker/refund binding unavailable", status: 422 };
  }
  const result = await createChangellyExchange({
    from: String(args.from), to: String(args.to), amount: Number(args.amount),
    address: String(args.address), refundAddress: String(args.refundAddress),
    tickerFrom, tickerTo, fixed: true,
    rateId: args.rateId ? String(args.rateId) : undefined,
  });
  if (!result.ok) return { ok: false as const, error: result.error, status: result.status ?? 502 };
  return { ok: true as const, exchange: {
    id: result.exchange.id, depositAddress: result.exchange.depositAddress,
    depositExtraId: result.exchange.depositExtraId,
    estimatedAmount: result.exchange.estimatedAmount == null ? null : Number(result.exchange.estimatedAmount),
    binding: result.exchange.binding ?? null,
  } };
}

export const providerSwapAdapters = createProviderSwapAdapters({
  simpleswap: { create: createSimpleSwap, status: getSimpleSwapStatus },
  changenow: { create: createChangeNow,
    status: async (id: string) => { const l = await getCNExchange(id); return l ? { ...l, status: l.status || "unknown" } : null; } },
  changelly: { create: createChangelly,
    status: async (id: string) => { const l = await getChangellyExchange(id); return l ? { ...l, status: l.status || "unknown" } : null; } },
});

/** F3 fresh server re-quote per execution venue, exact network/ticker. */
export async function quoteProviderForSwap(value: {
  venue: string; coinFrom: string; coinTo: string;
  networkFrom: string; networkTo: string; amount: number;
}) {
  let q: { estimatedAmount: number; minAmount: number | null; maxAmount?: number | null; rateId?: string; rateType?: string; expiresAt?: number } | null = null;
  if (value.venue === "simpleswap") {
    const tickerFrom = simpleSwapTicker(value.coinFrom, value.networkFrom);
    const tickerTo = simpleSwapTicker(value.coinTo, value.networkTo);
    if (!tickerFrom || !tickerTo) return null;
    q = await quoteFromSSPair(value.coinFrom, value.coinTo, value.amount, { from: tickerFrom, to: tickerTo }, { fixed: true });
  } else if (value.venue === "changenow") {
    const from = venueNetwork("changenow", value.coinFrom, value.networkFrom);
    const to = venueNetwork("changenow", value.coinTo, value.networkTo);
    if (!from || !to) return null;
    q = await quoteFromCN(value.coinFrom, value.coinTo, value.amount, { from, to }, { fixed: true });
  } else if (value.venue === "changelly") {
    const from = venueTicker("changelly", value.coinFrom, value.networkFrom);
    const to = venueTicker("changelly", value.coinTo, value.networkTo);
    if (!from || !to) return null;
    q = await quoteFromChangelly(value.coinFrom, value.coinTo, value.amount, { from, to }, { fixed: true });
  } else return null;
  if (!q) return null;
  return {
    estimatedOutput: q.estimatedAmount,
    minAmount: q.minAmount ?? NaN,
    maxAmount: q.maxAmount ?? NaN,
    rateId: q.rateId ?? null,
    rateType: q.rateType ?? null,
    expiresAt: q.expiresAt ?? null,
  };
}
export const quoteSimpleSwapForSwap = (value: {
  coinFrom: string; coinTo: string; networkFrom: string; networkTo: string; amount: number;
}) => quoteProviderForSwap({ venue: "simpleswap", ...value });

/** F5 aggregate: max(rolling 24h, outstanding unsettled) — PS-R03/PS-R09. */
export async function providerSwapDailyUsdUsed(ownerWallet: string): Promise<number> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await db
    .select({
      total: sql<string>`coalesce(sum(${providerSwapIntentsTable.amountUsd}) filter (where ${providerSwapIntentsTable.createdAt} >= ${since} and ${providerSwapIntentsTable.state} <> 'failed_definite'), 0)`,
      outstanding: sql<string>`coalesce(sum(${providerSwapIntentsTable.amountUsd}) filter (where ${providerSwapIntentsTable.state} not in ('failed_definite','terminal_settled','terminal_failed')), 0)`,
    })
    .from(providerSwapIntentsTable)
    .where(eq(providerSwapIntentsTable.ownerWallet, ownerWallet.toLowerCase()));
  return Math.max(Number(rows[0]?.total ?? 0), Number(rows[0]?.outstanding ?? 0));
}

/**
 * PS-R08: fresh identity-bound observed USD price for the exact signed
 * asset. No cache, no nominal stable peg, no symbol-only fallback: the
 * CoinGecko id comes from the verified asset registry and the provider's
 * own last_updated_at is the observation time. Any failure returns null
 * and the envelope validator fails closed.
 */
export async function providerSwapUsdValuation(value: {
  venue: string; coinFrom: string; networkFrom: string; assetFrom: string;
}): Promise<{ assetIdentity: string; priceId: string; priceUsd: number;
  observedAt: number; source: string; nominal: false } | null> {
  const identity = providerAssetIdentity(value.venue, value.coinFrom, value.networkFrom);
  if (!identity) return null;
  try {
    const apiKey = process.env.COINGECKO_API_KEY?.trim() || null;
    const usePro = Boolean(apiKey && !apiKey.startsWith("CG-"));
    const apiBase = usePro ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers[apiKey.startsWith("CG-") ? "x-cg-demo-api-key" : "x-cg-pro-api-key"] = apiKey;
    const url = `${apiBase}/simple/price?ids=${encodeURIComponent(identity.priceId)}`
      + `&vs_currencies=usd&include_last_updated_at=true`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const data = await res.json() as Record<string, { usd?: number; last_updated_at?: number }>;
    const row = data?.[identity.priceId];
    const priceUsd = Number(row?.usd);
    const observedAt = Number(row?.last_updated_at) * 1000;
    if (!(priceUsd > 0) || !Number.isFinite(observedAt) || observedAt <= 0) return null;
    return { assetIdentity: value.assetFrom, priceId: identity.priceId,
      priceUsd, observedAt, source: `coingecko:${identity.priceId}`, nominal: false };
  } catch { return null; }
}

/**
 * H2: fresh read-only journal-schema evidence from the live DB (current
 * schema, typed columns incl. numeric precision/scale, unique index).
 * Any DB error reports unavailable — never a false ready. No DDL.
 */
export async function fetchProviderSwapJournalSchema() {
  try {
    const { rows } = await pool.query<{
      column_name: string; data_type: string;
      numeric_precision: number | null; numeric_scale: number | null;
    }>(
      "SELECT column_name, data_type, numeric_precision, numeric_scale " +
      "FROM information_schema.columns " +
      "WHERE table_schema = current_schema() AND table_name = 'provider_swap_intents'",
    );
    const { rows: indexes } = await pool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes " +
      "WHERE schemaname = current_schema() AND tablename = 'provider_swap_intents'",
    );
    return providerSwapJournalSchemaDiagnostic(rows, indexes);
  } catch {
    return {
      table: "provider_swap_intents", status: "unavailable",
      tablePresent: false, expectedColumns: [], settlementColumns: [],
      missingColumns: [], missingSettlementColumns: [], typeMismatches: [],
      typesVerified: false, settlementSchemaReady: false,
      indexVerified: false, schemaReady: false, readOnly: true,
      note: "Diagnostic unavailable — schema state unknown, not ready.",
    };
  }
}

/**
 * H2 execution decision with live schema evidence. The DB is consulted
 * only when env/kill/preflight already pass (decision blocked solely on
 * schema), so the pinned-off path stays DB-free; every other state
 * returns the env decision unchanged and closed.
 */
export async function providerSwapExecutionDecisionWithSchema(
  env: Record<string, string | undefined> = process.env,
) {
  const envDecision = providerSwapExecutionDecision(env);
  if (envDecision.code !== "PROVIDER_SWAP_SCHEMA_UNVERIFIED") return envDecision;
  const schema = await fetchProviderSwapJournalSchema();
  return providerSwapExecutionDecision(env, schema);
}
