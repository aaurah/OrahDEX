/**
 * SimpleSwap API helper (v1).
 *
 * Supports two modes:
 *   A) USDT-in buy flow (legacy)  — quoteFromSS / getSsRange / createSsExchange
 *   B) General any→any swap       — quoteFromSSPair / getSsRangePair / createSsExchangePair
 *
 * Mode B unlocks SimpleSwap as a full meta-router competitor for all pairs.
 *
 * Auth: ?api_key=<KEY> query parameter (no header).
 * Docs: https://api.simpleswap.io/swagger
 */

import { logger } from "./logger.js";

const SS_BASE = "https://api.simpleswap.io";
// PS-R10: provider-confirmed expiry only. Parse ISO / epoch-seconds /
// epoch-ms provider fields; never fabricate a local expiry.
function parseProviderExpiryMs(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : undefined;
}

const API_KEY = process.env.SIMPLESWAP_API_KEY ?? "";

/* OrahDEX coin symbol → SimpleSwap currency ticker.
   Tickers verified against SimpleSwap's `/get_all_currencies` endpoint. */
/* Verified live against /get_all_currencies + /get_estimated (May 2026).
   DOT is intentionally absent: SimpleSwap has no clean native-Polkadot ticker
   (only `dotassethub` / `dotbsc`), so DOT small-orders are unsupported; orders
   ≥ $122 still fulfill via LetsExchange. */
export const SS_COIN_TICKER: Record<string, string> = {
  BTC:   "btc",
  ETH:   "eth",
  BSV:   "bsv",
  BNB:   "bnb-bsc",
  SOL:   "sol",
  XRP:   "xrp",
  ADA:   "ada",
  DOGE:  "doge",
  AVAX:  "avaxc",
  MATIC: "pol",
  USDT:  "usdterc20",
  USDC:  "usdc",
  LINK:  "link",
  UNI:   "uni",
};

export function isSimpleSwapConfigured(): boolean {
  return API_KEY.length > 0;
}

async function ssRequest(
  path: string,
  params: Record<string, string | number | boolean> = {},
  method: "GET" | "POST" = "GET",
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: unknown; requestMayHaveReachedProvider: boolean }> {
  if (!API_KEY) {
    return { ok: false, status: 0, data: { error: "SIMPLESWAP_API_KEY not configured" }, requestMayHaveReachedProvider: false };
  }
  const qs = new URLSearchParams({ api_key: API_KEY });
  for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
  const url = `${SS_BASE}${path}?${qs.toString()}`;

  // SSRF guard: verify the URL stays within the hardcoded API base.
  if (!url.startsWith(SS_BASE + "/")) {
    return { ok: false, status: 0, data: { error: "Invalid request path" }, requestMayHaveReachedProvider: false };
  }

  try {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: method === "POST" && body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8_000),
    });
    const text = await res.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { ok: res.ok, status: res.status, data, requestMayHaveReachedProvider: true };
  } catch (e: any) {
    return { ok: false, status: 0, data: { error: e?.message ?? "network error" }, requestMayHaveReachedProvider: true };
  }
}

// ─── General any→any helpers (Mode B) ────────────────────────────────────────

/**
 * Resolve a coin symbol to a SimpleSwap ticker.
 * Falls back to lowercase if not in the map (handles many coins automatically).
 */
export function toSsTicker(symbol: string): string {
  return SS_COIN_TICKER[symbol.toUpperCase()] ?? symbol.toLowerCase();
}

/**
 * General quote: how many `to` coins do we get for `amount` of `from`?
 */
export async function quoteFromSSPair(
  from:   string,
  to:     string,
  amount: number,
  providerTickers?: { from?: string; to?: string },
  opts?: { fixed?: boolean },
): Promise<{ estimatedAmount: number; minAmount: number | null; maxAmount: number | null; rateId?: string; rateType?: string; expiresAt?: number } | null> {
  const tickerFrom = providerTickers?.from?.trim().toLowerCase() || toSsTicker(from);
  const tickerTo   = providerTickers?.to?.trim().toLowerCase() || toSsTicker(to);

  const [estimateRes, rangeRes] = await Promise.all([
    ssRequest("/get_estimated", { fixed: opts?.fixed === true, currency_from: tickerFrom, currency_to: tickerTo, amount }),
    ssRequest("/get_ranges",    { fixed: opts?.fixed === true, currency_from: tickerFrom, currency_to: tickerTo }),
  ]);

  // Parse range data first — needed in both success and below-minimum paths
  let minAmount: number | null = null;
  let maxAmount: number | null = null;
  if (rangeRes.ok && rangeRes.data && typeof rangeRes.data === "object") {
    const rd = rangeRes.data as Record<string, unknown>;
    minAmount = rd.min != null ? parseFloat(String(rd.min)) || null : null;
    const maxRaw = rd.max != null ? parseFloat(String(rd.max)) : null;
    maxAmount = maxRaw && !Number.isNaN(maxRaw) && maxRaw > 0 ? maxRaw : null;
  }

  // 422 = amount is below the minimum (pair IS supported, just under threshold).
  // Extract the minimum from the error description and return it so the caller
  // can set canExecute=false and surface the minimum to the user.
  if (estimateRes.status === 422) {
    if (minAmount == null && estimateRes.data && typeof estimateRes.data === "object") {
      const ed = estimateRes.data as Record<string, unknown>;
      const desc = String(ed.description ?? "");
      const match = desc.match(/Min:\s*([\d.]+)/i);
      if (match) minAmount = parseFloat(match[1]) || null;
    }
    // estimatedAmount=0 signals canExecute=false in metaRouter
    if (minAmount != null) return { estimatedAmount: 0, minAmount, maxAmount };
    return null; // pair exists but minimum unknown
  }

  if (!estimateRes.ok || estimateRes.data == null) return null;

  let estimatedAmount = 0;
  let rateId: string | undefined;
  let expiresAt: number | undefined;
  const ed = estimateRes.data;
  if (typeof ed === "string" || typeof ed === "number") {
    estimatedAmount = parseFloat(String(ed)) || 0;
  } else if (typeof ed === "object") {
    const d = ed as Record<string, unknown>;
    estimatedAmount = parseFloat(String(d.estimated_amount ?? d.amount ?? "")) || 0;
    if (d.rate_id) rateId = String(d.rate_id);
    expiresAt = parseProviderExpiryMs(d.valid_until ?? d.expires_at ?? d.rate_id_expired_at);
  }
  if (estimatedAmount <= 0) return null;
  // PS-01: fixed quote without a rate lock is not executable.
  if (opts?.fixed && (!rateId || !expiresAt)) return null;
  return { estimatedAmount, minAmount, maxAmount,
    ...(opts?.fixed ? { rateId, rateType: "fixed", expiresAt } : {}) };
}

/**
 * General create exchange for any from→to pair.
 */
export async function createSsExchangePair(args: {
  from:       string;
  to:         string;
  amount:     number;
  address:    string;
  refundAddress?: string;
  extraId?:   string;
  providerTickerFrom?: string;
  providerTickerTo?:   string;
  fixed?: boolean;
  rateId?: string;
}): Promise<{ ok: true; exchange: SsExchange } | { ok: false; error: string; status: number; requestMayHaveReachedProvider: boolean }> {
  const tickerFrom = args.providerTickerFrom?.trim().toLowerCase() || toSsTicker(args.from);
  const tickerTo   = args.providerTickerTo?.trim().toLowerCase() || toSsTicker(args.to);

  const body: Record<string, unknown> = {
    fixed:                args.fixed === true,
    currency_from:        tickerFrom,
    currency_to:          tickerTo,
    amount:               parseFloat(args.amount.toFixed(8)),
    address_to:           args.address.trim(),
    extra_id_to:          args.extraId ?? "",
    user_refund_address:  args.refundAddress?.trim() ?? "",
    user_refund_extra_id: "",
  };
  if (args.fixed && args.rateId) body["rate_id"] = args.rateId;

  const { ok, status, data, requestMayHaveReachedProvider } = await ssRequest("/create_exchange", {}, "POST", body);
  if (!ok || !data || typeof data !== "object") {
    const d = data as Record<string, unknown> | null;
    const msg = (d?.message as string) ?? (d?.error as string) ?? `SimpleSwap HTTP ${status}`;
    logger.error({ msg, status }, "SimpleSwap: create_exchange (pair) failed");
    return { ok: false, error: msg, status, requestMayHaveReachedProvider };
  }

  const d = data as Record<string, unknown>;
  const id = String(d.id ?? "");
  const depositAddress = String(d.address_from ?? "");
  if (!id || !depositAddress) {
    // Response received but unusable: exchange may exist — unknown, no retry.
    return { ok: false, error: "SimpleSwap response missing id or address_from", status: 502, requestMayHaveReachedProvider: true };
  }
  return {
    ok: true,
    exchange: {
      id,
      depositAddress,
      depositExtraId:   d.extra_id_from ? String(d.extra_id_from) : null,
      withdrawalAmount: d.amount_to     ? String(d.amount_to)     : null,
      binding: {
        recipient: d.address_to ? String(d.address_to) : null,
        refundAddress: d.user_refund_address ? String(d.user_refund_address) : null,
        from: d.currency_from ? String(d.currency_from) : null,
        to: d.currency_to ? String(d.currency_to) : null,
        amountFrom: d.amount_from != null ? Number(d.amount_from) : null,
      },
    },
  };
}

// ─── Legacy USDT-in helpers (Mode A) ─────────────────────────────────────────

/* Quote: how many target-coin do we get for `netUsdt` USDT-ERC20?
   Returns ratePerCoin = USD price the customer effectively pays per unit. */
export async function quoteFromSS(
  coinSymbol: string,
  netUsdt: number,
): Promise<{ coinAmount: number; ratePerCoin: number } | null> {
  const ticker = SS_COIN_TICKER[coinSymbol.toUpperCase()];
  if (!ticker) return null;

  const { ok, data } = await ssRequest("/get_estimated", {
    fixed:         false,
    currency_from: "usdterc20",
    currency_to:   ticker,
    amount:        netUsdt.toFixed(4),
  });
  if (!ok || data == null) return null;

  /* SimpleSwap returns either a bare numeric string or { estimated_amount }.
     Handle both shapes defensively. */
  let coinAmount = 0;
  if (typeof data === "string" || typeof data === "number") {
    coinAmount = parseFloat(String(data)) || 0;
  } else if (typeof data === "object") {
    const d = data as Record<string, unknown>;
    coinAmount = parseFloat(String(d.estimated_amount ?? d.amount ?? "")) || 0;
  }

  if (coinAmount <= 0) return null;
  return { coinAmount, ratePerCoin: netUsdt / coinAmount };
}

/* Min/max swap range (in USDT) for a given pair.
   Used to gate orders before creating a Stripe PI. */
export async function getSsRange(
  coinSymbol: string,
): Promise<{ min: number; max: number | null } | null> {
  const ticker = SS_COIN_TICKER[coinSymbol.toUpperCase()];
  if (!ticker) return null;
  const { ok, data } = await ssRequest("/get_ranges", {
    fixed:         false,
    currency_from: "usdterc20",
    currency_to:   ticker,
  });
  if (!ok || !data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const min = parseFloat(String(d.min ?? "")) || 0;
  const maxRaw = d.max == null ? null : parseFloat(String(d.max));
  const max = maxRaw && !Number.isNaN(maxRaw) && maxRaw > 0 ? maxRaw : null;
  return { min, max };
}

export interface SsExchange {
  id:              string;
  depositAddress:  string;          // where OrahDEX must send USDT
  depositExtraId:  string | null;
  withdrawalAmount: string | null;  // estimated coin user receives
  binding?: { recipient: string | null; refundAddress: string | null; from: string | null; to: string | null; amountFrom: number | null };
}

export async function createSsExchange(args: {
  coinSymbol:      string;
  netUsdt:         number;
  walletAddress:   string;
  walletExtraId?:  string;
}): Promise<
  | { ok: true; exchange: SsExchange }
  | {
      ok: false;
      error: string;
      status: number;
      requestMayHaveReachedProvider: boolean;
      exchangeId?: string;
      depositAddress?: string;
      depositExtraId?: string | null;
      withdrawalAmount?: string | null;
    }
> {
  const ticker = SS_COIN_TICKER[args.coinSymbol.toUpperCase()];
  if (!ticker) {
    return {
      ok: false,
      error: `No SimpleSwap ticker for ${args.coinSymbol}`,
      status: 0,
      requestMayHaveReachedProvider: false,
    };
  }

  const body = {
    fixed:                  false,
    currency_from:          "usdterc20",
    currency_to:            ticker,
    amount:                 parseFloat(args.netUsdt.toFixed(4)),
    address_to:             args.walletAddress.trim(),
    extra_id_to:            args.walletExtraId ?? "",
    user_refund_address:    "",
    user_refund_extra_id:   "",
  };

  const { ok, status, data, requestMayHaveReachedProvider } = await ssRequest("/create_exchange", {}, "POST", body);
  if (!ok || !data || typeof data !== "object") {
    const d = data as Record<string, unknown> | null;
    const msg = (d?.message as string) ?? (d?.error as string) ?? `SimpleSwap HTTP ${status}`;
    logger.error({ msg, body }, "SimpleSwap: create_exchange failed");
    return { ok: false, error: msg, status, requestMayHaveReachedProvider };
  }

  const d = data as Record<string, unknown>;
  const id = String(d.id ?? "");
  const depositAddress = String(d.address_from ?? "");
  if (!id || !depositAddress) {
    return {
      ok: false,
      error: "SimpleSwap response missing id or address_from",
      status,
      requestMayHaveReachedProvider,
      exchangeId: id || undefined,
      depositAddress: depositAddress || undefined,
      depositExtraId: d.extra_id_from ? String(d.extra_id_from) : null,
      withdrawalAmount: d.amount_to ? String(d.amount_to) : null,
    };
  }
  return {
    ok: true,
    exchange: {
      id,
      depositAddress,
      depositExtraId:  d.extra_id_from ? String(d.extra_id_from) : null,
      withdrawalAmount: d.amount_to ? String(d.amount_to) : null,
    },
  };
}

export async function getSsExchange(id: string): Promise<{
  status: string;
  txTo:   string | null;
  payoutAmount: number | null;
  recipient: string | null;
  refundHash: string | null;
  refundAmount: number | null;
  refundFee: number | null;
  refundAddress: string | null;
} | null> {
  const { ok, data } = await ssRequest("/get_exchange", { id });
  if (!ok || !data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const numOrNull = (v: unknown) => { const n = Number(v);
    return v != null && v !== "" && Number.isFinite(n) ? n : null; };
  return {
    status: String(d.status ?? ""),
    txTo:   d.tx_to ? String(d.tx_to) : null,
    payoutAmount: numOrNull(d.amount_to),
    recipient: d.address_to ? String(d.address_to) : null,
    refundHash: d.tx_refund ? String(d.tx_refund)
      : d.refund_tx ? String(d.refund_tx) : null,
    refundAmount: numOrNull(d.refund_amount),
    refundFee: numOrNull(d.refund_fee),
    refundAddress: d.user_refund_address ? String(d.user_refund_address) : null,
  };
}

// ─── Coin catalog ─────────────────────────────────────────────────────────────

export interface SsCurrency {
  symbol:     string;
  name:       string;
  network:    string | null;
  image:      string | null;
  hasExtraId: boolean;
  contractAddress: string | null;
}

/**
 * Fetch the full SimpleSwap coin catalog (~3 000+ currencies).
 * Returns [] when SIMPLESWAP_API_KEY is not configured or the request fails.
 */
export async function fetchSSCurrencies(): Promise<SsCurrency[]> {
  const { ok, data } = await ssRequest("/get_all_currencies");
  if (!ok || !Array.isArray(data)) return [];
  return (data as Record<string, unknown>[]).map(c => ({
    symbol:     String(c.symbol  ?? ""),
    name:       String(c.name    ?? ""),
    network:    c.network  ? String(c.network)  : null,
    image:      c.image    ? String(c.image)    : null,
    hasExtraId: !!(c.has_extra_id),
    contractAddress: [c.contractAddress, c.contract_address, c.tokenAddress, c.token_address, c.address]
      .find(v => typeof v === "string" && v.trim()) as string | undefined ?? null,
  }));
}
