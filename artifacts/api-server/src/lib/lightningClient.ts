/**
 * lightningClient.ts — LND REST API client for OrahDEX Lightning Network integration.
 *
 * Endpoints used:
 *   POST /v1/invoices                   - create invoice for deposit
 *   GET  /v1/invoice/:r_hash            - check invoice status
 *   POST /v1/channels/transactions      - send payment
 *   GET  /v1/balance/channels           - check channel balance
 *   GET  /v1/getinfo                    - check node is online
 *
 * Configuration (environment variables):
 *   LND_REST_URL        - e.g. https://localhost:8080
 *   LND_MACAROON        - hex-encoded admin macaroon for auth
 *   LND_TLS_CA_CERT     - PEM CA certificate to pin a self-signed LND cert.
 *                         Verification is always on; LND_TLS_SKIP_VERIFY=true
 *                         is refused (macaroon must never cross unverified TLS).
 */

import https from "node:https";
import { logger } from "./logger.js";
import { lndTransportDecision } from "./transportSecurity.mjs";

// ── Config helpers ─────────────────────────────────────────────────────────────

const LND_MACAROON  = process.env.LND_MACAROON ?? "";
const transport = lndTransportDecision(process.env);
const LND_REST_URL = transport.ok ? transport.baseUrl : "";
if (!transport.ok && transport.reason !== "not_configured") {
  logger.warn({ reason: transport.reason }, "lightningClient: LND transport configuration refused");
}

// ── Public types ───────────────────────────────────────────────────────────────

export interface LightningInvoice {
  paymentRequest: string;  // BOLT-11 invoice string (lnbc...)
  rHash: string;           // hex payment hash (used to track settlement)
  expirySeconds: number;
  amountSat: number;
}

export interface LightningPayment {
  paymentHash: string;
  feeSat: number;
  status: "succeeded" | "failed" | "in_flight";
}

// ── Internal HTTP helper ───────────────────────────────────────────────────────

/**
 * Raw fetch against the LND REST API.
 * Handles the custom TLS agent and Macaroon header injection.
 */
async function lndFetch(
  path: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const { method = "GET", body, timeoutMs = 15_000 } = options;
  if (!transport.ok) throw new Error("LND_TRANSPORT_CONFIG_INVALID");
  // node:https directly: native fetch (undici) ignores https.Agent, so the
  // pinned private CA would silently not apply. Here ca + rejectUnauthorized
  // are honoured by the actual TLS handshake; verification cannot be off.
  const url = new URL(`${LND_REST_URL}${path}`);
  if (url.protocol !== "https:") throw new Error("LND_TRANSPORT_CONFIG_INVALID");
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return await new Promise((resolve, reject) => {
    const req = https.request(url, {
      method,
      agent: false,
      rejectUnauthorized: true,
      ...(transport.caCert ? { ca: transport.caCert } : {}),
      headers: {
        "Grpc-Metadata-macaroon": LND_MACAROON,
        "Content-Type": "application/json",
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = []; let size = 0;
      res.on("data", (c: Buffer) => { size += c.length; if (size > 1_048_576) req.destroy(new Error("LND_RESPONSE_TOO_LARGE")); else chunks.push(c); });
      res.on("end", () => {
        let json: unknown; try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { json = null; }
        const status = res.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status, body: json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("LND_REQUEST_TIMEOUT")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ── Public API ─────────────────────────────────────────────────────────────────

/** Returns true if the required LND env vars are set. */
export function isLndConfigured(): boolean {
  return Boolean(transport.ok && LND_REST_URL && LND_MACAROON);
}

/**
 * Pings the LND node via GET /v1/getinfo.
 * Returns false (never throws) if the node is unreachable or misconfigured.
 */
export async function pingLnd(): Promise<boolean> {
  if (!isLndConfigured()) return false;
  try {
    const result = await lndFetch("/v1/getinfo", { timeoutMs: 5_000 });
    return result.ok;
  } catch (err: any) {
    logger.debug({ err: err?.message }, "lightningClient: pingLnd failed");
    return false;
  }
}

/**
 * Creates a BOLT-11 invoice for a Lightning deposit.
 * Throws Error("LND_NOT_CONFIGURED") if LND env vars are absent.
 */
export async function createInvoice(params: {
  amountSat: number;
  memo: string;
  expirySeconds?: number;
}): Promise<LightningInvoice> {
  if (!isLndConfigured()) throw new Error("LND_NOT_CONFIGURED");

  const expiry = params.expirySeconds ?? 3600;

  const result = await lndFetch("/v1/invoices", {
    method: "POST",
    body: {
      value:  params.amountSat,
      memo:   params.memo,
      expiry: expiry,
    },
  });

  if (!result.ok) {
    throw new Error(`LND createInvoice failed (${result.status}): ${JSON.stringify(result.body)}`);
  }

  const data = result.body as {
    payment_request?: string;
    r_hash?: string;          // base64 in some LND versions
    r_hash_str?: string;      // hex in LND REST
  };

  if (!data.payment_request) {
    throw new Error("LND returned no payment_request");
  }

  // LND REST returns r_hash as base64 and r_hash_str as hex
  const rHash = data.r_hash_str
    ? data.r_hash_str
    : Buffer.from(data.r_hash ?? "", "base64").toString("hex");

  return {
    paymentRequest: data.payment_request,
    rHash,
    expirySeconds: expiry,
    amountSat: params.amountSat,
  };
}

/**
 * Checks the settlement status of an invoice by its payment hash (hex).
 */
export async function checkInvoice(rHashHex: string): Promise<{
  settled: boolean;
  amountSat: number;
  settledAt?: number;
}> {
  if (!isLndConfigured()) throw new Error("LND_NOT_CONFIGURED");

  // LND REST uses URL-safe base64 for the r_hash path parameter
  const rHashB64 = Buffer.from(rHashHex, "hex").toString("base64url");
  const result   = await lndFetch(`/v1/invoice/${encodeURIComponent(rHashB64)}`);

  if (!result.ok) {
    throw new Error(`LND checkInvoice failed (${result.status}): ${JSON.stringify(result.body)}`);
  }

  const data = result.body as {
    settled?: boolean;
    value?: string;
    amt_paid_sat?: string;
    settle_date?: string;  // unix timestamp as string
  };

  // Do not substitute the invoice face value for observed paid satoshis.
  const paid = String(data.amt_paid_sat ?? "");
  const amountSat = /^\d+$/.test(paid) && Number.isSafeInteger(Number(paid)) ? Number(paid) : 0;
  const settledAt = data.settle_date ? parseInt(data.settle_date, 10) : undefined;

  return {
    settled: data.settled === true,
    amountSat,
    ...(settledAt ? { settledAt } : {}),
  };
}

/**
 * Sends a Lightning payment for a BOLT-11 invoice (used for withdrawals).
 * Throws Error("LND_NOT_CONFIGURED") if LND env vars are absent.
 */
export async function sendPayment(params: {
  paymentRequest: string;
  maxFeeSat?: number;
}): Promise<LightningPayment> {
  if (!isLndConfigured()) throw new Error("LND_NOT_CONFIGURED");

  const maxFee = params.maxFeeSat ?? 100;

  const result = await lndFetch("/v1/channels/transactions", {
    method: "POST",
    body: {
      payment_request: params.paymentRequest,
      fee_limit: { fixed: maxFee },
    },
    timeoutMs: 60_000,  // payments can take up to ~60s to route
  });

  if (!result.ok) {
    throw new Error(`LND sendPayment failed (${result.status}): ${JSON.stringify(result.body)}`);
  }

  const data = result.body as {
    payment_hash?: string;
    payment_route?: { total_fees?: string };
    payment_error?: string;
  };

  if (data.payment_error) {
    // LND returned a terminal payment_error: the payment definitively
    // did not succeed, so the caller may refund. Every other failure
    // (timeout, transport, HTTP error) is ambiguous — the payment may
    // have succeeded — and must go to reconciliation, never refund.
    const err = new Error(`Lightning payment error: ${data.payment_error}`) as Error & { code?: string };
    err.code = "LND_PAYMENT_DEFINITELY_FAILED";
    throw err;
  }

  const feeSat = parseInt(data.payment_route?.total_fees ?? "0", 10) || 0;

  return {
    paymentHash: data.payment_hash ?? "",
    feeSat,
    status: "succeeded",
  };
}

/**
 * Returns the local (outbound) and remote (inbound) channel balances in satoshis.
 */
export async function getChannelBalance(): Promise<{ localSat: number; remoteSat: number }> {
  if (!isLndConfigured()) return { localSat: 0, remoteSat: 0 };

  try {
    const result = await lndFetch("/v1/balance/channels", { timeoutMs: 8_000 });

    if (!result.ok) return { localSat: 0, remoteSat: 0 };

    const data = result.body as {
      local_balance?:  { sat?: string };
      remote_balance?: { sat?: string };
      balance?: string;          // older LND versions return a flat "balance" field
    };

    const localSat  = parseInt(data.local_balance?.sat  ?? data.balance ?? "0", 10) || 0;
    const remoteSat = parseInt(data.remote_balance?.sat ?? "0", 10) || 0;

    return { localSat, remoteSat };
  } catch (err: any) {
    logger.debug({ err: err?.message }, "lightningClient: getChannelBalance failed");
    return { localSat: 0, remoteSat: 0 };
  }
}
