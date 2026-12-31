/**
 * changenow.ts — ChangeNOW API helper
 *
 * Docs: https://documenter.getpostman.com/view/8180765/SVfTPnM8
 *
 * Flow:
 *   1. Quote   — GET /v2/exchange/estimated-amount   (estimate output for given input)
 *   2. Min     — GET /v2/exchange/min-amount          (pair minimum)
 *   3. Create  — POST /v2/exchange                   (returns deposit address)
 *   4. Status  — GET /v2/exchange/{id}               (poll for completion)
 *
 * Auth: x-changenow-api-key header
 */

import { logger } from "./logger.js";

const CN_BASE = "https://api.changenow.io/v2";
// PS-R10: provider-confirmed expiry only. Parse ISO / epoch-seconds /
// epoch-ms provider fields; never fabricate a local expiry.
function parseProviderExpiryMs(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : undefined;
}


/* ── API key resolution: environment only ────────────────────────────────
   PS-ENV-02: no database credential fallback. A DB-stored key is not
   bound to this process environment, so it must never authorise calls
   to the production ChangeNOW host. Names only; values never logged. */
async function getApiKey(): Promise<string> {
  // CFG-CN-01 precedence: CHANGENOW_API_KEY > CHANGENOW_API > legacy
  // Changenow_API. Empty strings fall through; missing = unconfigured.
  return [process.env.CHANGENOW_API_KEY, process.env.CHANGENOW_API, process.env.Changenow_API]
    .find((v) => typeof v === "string" && v.trim()) ?? "";
}

export async function isChangeNowConfigured(): Promise<boolean> {
  return (await getApiKey()).length > 0;
}

export function invalidateCnKeyCache(): void {
  // Env-only resolution has no cache; kept for admin-route compatibility.
}

async function cnRequest(
  path: string,
  method: "GET" | "POST" = "GET",
  body?: unknown,
  params?: Record<string, string | number>,
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const apiKey = await getApiKey();
  if (!apiKey) {
    return { ok: false, status: 0, data: { error: "ChangeNOW key not configured (CHANGENOW_API_KEY / CHANGENOW_API / Changenow_API)" } };
  }

  let url = `${CN_BASE}${path}`;

  // SSRF guard: verify the URL stays within the hardcoded API base.
  if (!url.startsWith(CN_BASE + "/")) {
    return { ok: false, status: 0, data: { error: "Invalid request path" } };
  }

  if (params && Object.keys(params).length > 0) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
    url += `?${qs.toString()}`;
  }

  try {
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type":        "application/json",
        "x-changenow-api-key": apiKey,
      },
      body: method === "POST" && body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    let data: unknown = null;
    const text = await res.text();
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { ok: res.ok, status: res.status, data };
  } catch (e: any) {
    return { ok: false, status: 0, data: { error: e?.message ?? "network error" } };
  }
}

export interface CnQuoteResult {
  estimatedAmount:  number;
  minAmount:        number | null;
  maxAmount:        number | null;
  rateId?:          string;
  rateType?:        string;
  expiresAt?:       number;
}

/**
 * Get a quote: how much `to` coin do we get for `amount` of `from` coin.
 * Uses the "standard" (floating-rate) flow.
 */
export async function quoteFromCN(
  from: string,
  to: string,
  amount: number,
  networks?: { from?: string; to?: string },
  opts?: { fixed?: boolean },
): Promise<CnQuoteResult | null> {
  try {
    // Fire estimate + min-amount in parallel — the estimated-amount endpoint
    // doesn't always include minAmount inline, so we fetch it explicitly.
    const [estimateRes, minRes] = await Promise.all([
      cnRequest("/exchange/estimated-amount", "GET", undefined, {
        fromCurrency: from.toLowerCase(),
        toCurrency:   to.toLowerCase(),
        fromAmount:   amount,
        type:         "direct",
        flow:         opts?.fixed ? "fixed-rate" : "standard",
        ...(opts?.fixed ? { useRateId: "true" } : {}),
        ...(networks?.from ? { fromNetwork: networks.from } : {}),
        ...(networks?.to ? { toNetwork: networks.to } : {}),
      }),
      getCnMinAmount(from, to, networks),
    ]);

    if (!estimateRes.ok || !estimateRes.data || typeof estimateRes.data !== "object") return null;
    const d = estimateRes.data as Record<string, unknown>;
    const estimated = parseFloat(String(d.toAmount ?? d.estimatedAmount ?? "")) || 0;
    if (estimated <= 0) return null;

    // Prefer inline minAmount from the estimate response; fall back to dedicated call
    const inlineMin = d.minAmount != null ? parseFloat(String(d.minAmount)) || null : null;
    const inlineMax = d.maxAmount != null ? parseFloat(String(d.maxAmount)) || null : null;

    const rateId = d.rateId ? String(d.rateId) : undefined;
    const expiresAt = parseProviderExpiryMs(d.validUntil ?? d.rateIdExpiredAt ?? d.expiresAt);
    if (opts?.fixed && (!rateId || !expiresAt)) return null; // PS-01/PS-R10 no lock+expiry, no execution
    return {
      estimatedAmount: estimated,
      minAmount:       inlineMin ?? minRes,
      maxAmount:       inlineMax,
      rateId,
      ...(opts?.fixed ? { rateType: "fixed", expiresAt } : {}),
    };
  } catch (err) {
    logger.warn({ err }, "ChangeNOW: quoteFromCN failed");
    return null;
  }
}

/**
 * Get minimum exchange amount for a pair.
 */
export async function getCnMinAmount(
  from: string,
  to: string,
  networks?: { from?: string; to?: string },
): Promise<number | null> {
  try {
    const { ok, data } = await cnRequest("/exchange/min-amount", "GET", undefined, {
      fromCurrency: from.toLowerCase(),
      toCurrency:   to.toLowerCase(),
      flow:         "standard",
      ...(networks?.from ? { fromNetwork: networks.from } : {}),
      ...(networks?.to ? { toNetwork: networks.to } : {}),
    });
    if (!ok || !data || typeof data !== "object") return null;
    const d = data as Record<string, unknown>;
    const min = parseFloat(String(d.minAmount ?? "")) || 0;
    return min > 0 ? min : null;
  } catch {
    return null;
  }
}

export interface CnExchange {
  id:              string;
  depositAddress:  string;
  depositExtraId:  string | null;
  estimatedAmount: string | null;
  binding?: { recipient: string | null; refundAddress: string | null; from: string | null; to: string | null; networkFrom: string | null; networkTo: string | null; amountFrom: number | null };
}

/**
 * Create an exchange order. Returns the deposit address to send funds to.
 */
export async function createCNExchange(args: {
  from:           string;
  to:             string;
  amount:         number;
  address:        string;
  extraId?:       string;
  refundAddress?: string;
  rateId?:        string;
  networkFrom?:   string;
  networkTo?:     string;
  fixed?:         boolean;
}): Promise<{ ok: true; exchange: CnExchange } | { ok: false; error: string; status?: number }> {
  const body: Record<string, unknown> = {
    fromCurrency:    args.from.toLowerCase(),
    toCurrency:      args.to.toLowerCase(),
    fromAmount:      args.amount,
    address:         args.address.trim(),
    flow:            args.fixed ? "fixed-rate" : "standard",
  };
  if (args.networkFrom) body["fromNetwork"] = args.networkFrom;
  if (args.networkTo)   body["toNetwork"]   = args.networkTo;
  if (args.extraId)       body["extraId"]       = args.extraId;
  if (args.refundAddress) body["refundAddress"]  = args.refundAddress;
  if (args.rateId)        body["rateId"]         = args.rateId;

  const { ok, status, data } = await cnRequest("/exchange", "POST", body);
  if (!ok || !data || typeof data !== "object") {
    const d = data as Record<string, unknown> | null;
    const msg = (d?.message as string) ?? (d?.error as string) ?? `ChangeNOW HTTP ${status}`;
    logger.error({ msg, from: args.from, to: args.to }, "ChangeNOW: createCNExchange failed");
    return { ok: false, error: msg, status };
  }

  const d = data as Record<string, unknown>;
  const id = String(d.id ?? "");
  const depositAddress = String(d.payinAddress ?? d.depositAddress ?? "");
  if (!id || !depositAddress) {
    return { ok: false, error: "ChangeNOW response missing id or depositAddress", status: 502 };
  }

  return {
    ok: true,
    exchange: {
      id,
      depositAddress,
      depositExtraId:  d.payinExtraId   ? String(d.payinExtraId)  : null,
      estimatedAmount: d.expectedAmountTo ? String(d.expectedAmountTo) : null,
      binding: {
        recipient: (d.payoutAddress ?? d.address) ? String(d.payoutAddress ?? d.address) : null,
        refundAddress: d.refundAddress ? String(d.refundAddress) : null,
        from: d.fromCurrency ? String(d.fromCurrency) : null,
        to: d.toCurrency ? String(d.toCurrency) : null,
        networkFrom: d.fromNetwork ? String(d.fromNetwork) : null,
        networkTo: d.toNetwork ? String(d.toNetwork) : null,
        amountFrom: (d.expectedAmountFrom ?? d.amountExpectedFrom) != null
          ? Number(d.expectedAmountFrom ?? d.amountExpectedFrom) : null,
      },
    },
  };
}

export async function getCNExchange(id: string): Promise<{
  status: string;
  txTo:   string | null;
  payoutAmount: number | null;
  recipient: string | null;
  refundHash: string | null;
  refundAmount: number | null;
  refundFee: number | null;
  refundAddress: string | null;
} | null> {
  const safeId = id.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(safeId)) return null;

  const { ok, data } = await cnRequest(`/exchange/${encodeURIComponent(safeId)}`);
  if (!ok || !data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const numOrNull = (v: unknown) => { const n = Number(v);
    return v != null && v !== "" && Number.isFinite(n) ? n : null; };
  return {
    status: String(d.status ?? ""),
    txTo:   d.payoutHash ? String(d.payoutHash) : null,
    payoutAmount: numOrNull(d.amountTo),
    recipient: (d.payoutAddress ?? d.address) ? String(d.payoutAddress ?? d.address) : null,
    refundHash: d.refundHash ? String(d.refundHash) : null,
    refundAmount: numOrNull(d.refundAmount),
    refundFee: numOrNull(d.refundFee),
    refundAddress: d.refundAddress ? String(d.refundAddress) : null,
  };
}
