/**
 * providerSwapFrontend — pure helpers for the gated provider-swap
 * (provider-agnostic) Exchange flow. Execution stays server-gated OFF.
 *
 * Order of operations enforced by the panel (FE-02/FE-07):
 *   1. local validation (recipient/refund/memo) — no signature, no POST
 *   2. GET /provider-swap/pairs readiness — fail closed, no signature
 *   3. persist idempotency record, sign the create proof exactly once
 *   4. POST /provider-swap/exchange once, validate the created response
 *      before showing any deposit address (FE-06)
 * Status recovery is manual sign-to-refresh only (FE-03): the status
 * proof is single-use, so it is never polled and never signed on load.
 */

export interface ProviderSwapCreateInput {
  ownerWallet: string;
  coinFrom: string;
  coinTo: string;
  networkFrom: string | null;
  networkTo: string | null;
  amount: string;
  recipient: string;
  refundAddress: string;
  /** Executing venue, lowercase (e.g. "simpleswap"). Bound in the proof. */
  venue: string;
  /** Canonical min-received string; "" when the estimate carries none. */
  minReceived: string;
  idempotencyKey: string;
}

const EVM_NETWORK_KEYS = new Set([
  "eth", "ethereum", "erc20", "evm", "bsc", "bnb", "bep20", "binancesmartchain",
  "matic", "pol", "polygon", "optimism", "op", "arbitrum", "arb", "avax",
  "avaxc", "avalanche", "avalanchec", "ftm", "fantom", "celo", "base",
  "mnt", "mantle", "cro", "cronos", "linea", "zksync", "zksyncera", "zk",
  "scroll", "blast", "mode",
]);

/** Canonical network key so "ETH" / "ethereum" / "erc20" compare equal. */
export function canonicalProviderSwapNetwork(network?: string | null): string {
  const raw = String(network ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!raw) return "";
  if (raw === "eth" || raw.includes("ethereum") || raw.includes("erc20")) return "ethereum";
  if (raw === "trx" || raw.includes("tron") || raw.includes("trc20")) return "tron";
  if (raw === "bsc" || raw === "bnb" || raw.includes("binancesmartchain") || raw.includes("bep20")) return "bsc";
  if (raw === "matic" || raw === "pol" || raw.includes("polygon")) return "polygon";
  if (raw === "arb" || raw.includes("arbitrum")) return "arbitrum";
  if (raw === "op" || raw.includes("optimism")) return "optimism";
  if (raw === "avaxc" || raw.includes("avalanchec")) return "avalanche-c";
  if (raw.includes("solana") || raw === "sol") return "solana";
  if (raw.includes("bitcoin") || raw === "btc") return "bitcoin";
  return raw.replace(/network$/, "");
}

export function isEvmProviderSwapNetwork(network?: string | null): boolean {
  const raw = String(network ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return EVM_NETWORK_KEYS.has(raw) || canonicalProviderSwapNetwork(network) === "ethereum";
}

export function isEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(String(value ?? "").trim());
}

/**
 * Address format gate (FE-08): EVM networks require a 0x address; other
 * networks require a bounded, whitespace-free string. This is a format
 * check only — it never proves the address belongs to the user.
 */
export function validateProviderSwapAddress(
  address: string,
  network?: string | null,
): { ok: true } | { ok: false; error: string } {
  const value = String(address ?? "").trim();
  if (isEvmProviderSwapNetwork(network)) {
    return isEvmAddress(value)
      ? { ok: true }
      : { ok: false, error: "Enter a valid EVM address (0x followed by 40 hex characters) for this network." };
  }
  if (value.length < 10 || value.length > 128 || /\s/.test(value)) {
    return { ok: false, error: "Enter a valid wallet address for this network." };
  }
  return { ok: true };
}

/** Connected-wallet prefill (FE-08): only when the network is EVM. */
export function providerSwapPrefillAddress(
  walletAddress: string | null | undefined,
  network?: string | null,
): string {
  if (!walletAddress || !isEvmAddress(walletAddress)) return "";
  return isEvmProviderSwapNetwork(network) ? walletAddress : "";
}

/** Memo/tag requirement from any coin-catalog field spelling (FE-09). */
export function providerSwapMemoRequired(coin: any): boolean {
  if (!coin || typeof coin !== "object") return false;
  return Boolean(
    coin.hasExtraId ?? coin.has_extra_id ?? coin.has_extra ??
    coin.extra_id_required ?? coin.requires_memo ?? coin.memo_required,
  );
}

export function providerSwapFingerprint(input: Omit<ProviderSwapCreateInput, "idempotencyKey">): string {
  return [
    input.ownerWallet.toLowerCase(),
    input.coinFrom.toUpperCase(),
    input.coinTo.toUpperCase(),
    input.networkFrom ?? "",
    input.networkTo ?? "",
    input.amount,
    input.recipient,
    input.refundAddress,
    input.venue.toLowerCase(),
    input.minReceived,
  ].join("|");
}

export function buildProviderSwapCreateBody(input: ProviderSwapCreateInput): Record<string, unknown> {
  return {
    coin_from: input.coinFrom.toUpperCase(),
    coin_to: input.coinTo.toUpperCase(),
    network_from: input.networkFrom,
    network_to: input.networkTo,
    // Proof context binds amount as the exact string the user entered;
    // the server parses the same string.
    deposit_amount: input.amount,
    withdrawal: input.recipient,
    return: input.refundAddress,
    venue: input.venue.toLowerCase(),
    // null (not "") when absent: the server treats "" as a supplied
    // non-positive floor, while the proof context binds "" either way.
    min_received: input.minReceived ? input.minReceived : null,
    owner_wallet: input.ownerWallet.toLowerCase(),
    idempotency_key: input.idempotencyKey,
  };
}

/**
 * Context must match the server's requireFinancialActionProof exactly
 * (routes/letsexchange.ts /provider-swap/exchange). Every field that can
 * move money is bound: venue, both networks, refund and min-received
 * included, canonical strings, "" when absent (FE-04).
 */
export function providerSwapCreateProofContext(input: ProviderSwapCreateInput): Record<string, string> {
  return {
    action: "provider-swap.create",
    idempotencyKey: input.idempotencyKey,
    pair: `${input.coinFrom.toUpperCase()}/${input.coinTo.toUpperCase()}`,
    amount: input.amount,
    recipient: input.recipient,
    venue: input.venue.toLowerCase(),
    networkFrom: input.networkFrom ?? "",
    networkTo: input.networkTo ?? "",
    refundAddress: input.refundAddress,
    minReceived: input.minReceived,
  };
}

export function providerSwapStatusProofContext(idempotencyKey: string, providerId: string): Record<string, string> {
  return { action: "provider-swap.status", idempotencyKey, providerId };
}

export function providerSwapIntentStatusUrl(
  apiBase: string,
  idempotencyKey: string,
  providerId: string,
  ownerWallet: string,
): string {
  const q = new URLSearchParams({
    idempotency_key: idempotencyKey,
    provider_id: providerId,
    owner_wallet: ownerWallet.toLowerCase(),
  });
  return `${apiBase}/provider-swap/intent-status?${q.toString()}`;
}

export const PROVIDER_SWAP_STATUS_UNAVAILABLE =
  "Status refresh unavailable for this entry: it has no owner-bound swap key, " +
  "and legacy unauthenticated status is disabled.";

// ─── Readiness (FE-07) ───────────────────────────────────────────────────────

export interface ProviderSwapReadiness {
  ready: boolean;
  message: string;
}

export function providerSwapReadinessDecision(status: number, data: any): ProviderSwapReadiness {
  if (status === 200 && data && data.executionEnabled === true) {
    return { ready: true, message: "" };
  }
  return {
    ready: false,
    message:
      "Provider swap execution is disabled. Estimates are comparison only; " +
      "no signature was requested and no order or deposit address was created.",
  };
}

/** GET readiness; any fetch/parse failure fails closed (FE-07). */
export async function checkProviderSwapReadiness(
  fetchFn: (url: string, init?: any) => Promise<any>,
  apiBase: string,
): Promise<ProviderSwapReadiness> {
  try {
    const r = await fetchFn(`${apiBase}/provider-swap/pairs`, { cache: "no-store" });
    const data = await r.json().catch(() => null);
    return providerSwapReadinessDecision(r.status, data);
  } catch {
    return {
      ready: false,
      message:
        "Could not verify provider swap readiness, so nothing was signed or submitted. " +
        "No order or deposit address was created.",
    };
  }
}

/** FE-R05: only executable venues may proceed; quote-only never substitutes. */
export function providerSwapExecutableVenue(venue: unknown): string | null {
  const v = String(venue ?? "").toLowerCase();
  return ["simpleswap", "changenow", "changelly"].includes(v) ? v : null;
}

// ─── Persistent idempotency (FE-05) ──────────────────────────────────────────

export type ProviderSwapIdempotencyState = "pending" | "submitted-unknown" | "resolved";

export interface ProviderSwapIdempotencyRecord {
  fingerprint: string;
  key: string;
  state: ProviderSwapIdempotencyState;
  ownerWallet?: string;
  updatedAt?: number;
}

export interface ProviderSwapStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY = "provider_swap_idempotency_v2";
const LEGACY_STORAGE_KEY = "provider_swap_idempotency_v1";

function validRecord(r: any): r is ProviderSwapIdempotencyRecord {
  return Boolean(r && typeof r.fingerprint === "string" && r.fingerprint &&
    typeof r.key === "string" && r.key &&
    ["pending", "submitted-unknown", "resolved"].includes(r.state));
}

/** FE-R01: owner-scoped collection; unresolved records are never overwritten. */
export function loadProviderSwapIdempotencyRecords(
  storage: ProviderSwapStorage,
): ProviderSwapIdempotencyRecord[] {
  try {
    const raw = storage.getItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(validRecord);
    }
    const legacy = storage.getItem(LEGACY_STORAGE_KEY);
    if (legacy) {
      const parsed = JSON.parse(legacy);
      if (validRecord(parsed)) return [parsed];
    }
  } catch { /* corrupted storage reads as no records */ }
  return [];
}

function saveRecords(storage: ProviderSwapStorage, records: ProviderSwapIdempotencyRecord[]): void {
  // Prune resolved only; unresolved recovery records are kept indefinitely.
  const unresolved = records.filter((r) => r.state !== "resolved");
  const resolved = records.filter((r) => r.state === "resolved").slice(-20);
  try {
    storage.setItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY, JSON.stringify([...unresolved, ...resolved]));
  } catch { /* storage unavailable: in-memory ref still guards this session */ }
}

/** Most relevant record: latest unresolved, else latest overall. */
export function loadProviderSwapIdempotency(
  storage: ProviderSwapStorage,
): ProviderSwapIdempotencyRecord | null {
  const records = loadProviderSwapIdempotencyRecords(storage);
  const unresolved = records.filter((r) => r.state !== "resolved");
  return unresolved[unresolved.length - 1] ?? records[records.length - 1] ?? null;
}

export function saveProviderSwapIdempotency(
  storage: ProviderSwapStorage,
  record: ProviderSwapIdempotencyRecord,
): void {
  const records = loadProviderSwapIdempotencyRecords(storage)
    .filter((r) => !(r.fingerprint === record.fingerprint && r.key === record.key));
  saveRecords(storage, [...records, record]);
}

export function resolveProviderSwapIdempotency(
  storage: ProviderSwapStorage,
  fingerprint: string,
  makeKey: () => string,
): { key: string; reused: boolean; state: ProviderSwapIdempotencyState } {
  const records = loadProviderSwapIdempotencyRecords(storage);
  const existing = [...records].reverse()
    .find((r) => r.fingerprint === fingerprint && r.state !== "resolved");
  if (existing) return { key: existing.key, reused: true, state: existing.state };
  const key = makeKey();
  saveRecords(storage, [...records, {
    fingerprint, key, state: "pending",
    ownerWallet: fingerprint.split("|")[0] ?? "", updatedAt: Date.now(),
  }]);
  return { key, reused: false, state: "pending" };
}

/**
 * FE-R03: cross-tab atomic resolve via Web Locks when available; the
 * second tab re-reads storage inside the lock and reuses the same key.
 * Server journal reservation remains authoritative for duplicates.
 */
export async function resolveProviderSwapIdempotencyLocked(
  storage: ProviderSwapStorage,
  fingerprint: string,
  makeKey: () => string,
  lockManager?: { request(name: string, cb: () => unknown): Promise<unknown> } | null,
): Promise<{ key: string; reused: boolean; state: ProviderSwapIdempotencyState }> {
  if (lockManager && typeof lockManager.request === "function") {
    return lockManager.request("provider-swap-idempotency", () =>
      resolveProviderSwapIdempotency(storage, fingerprint, makeKey)) as Promise<any>;
  }
  return resolveProviderSwapIdempotency(storage, fingerprint, makeKey);
}

export function markProviderSwapIdempotency(
  storage: ProviderSwapStorage,
  fingerprint: string,
  key: string,
  state: ProviderSwapIdempotencyState,
): void {
  const records = loadProviderSwapIdempotencyRecords(storage);
  saveRecords(storage, records.map((r) =>
    r.fingerprint === fingerprint && r.key === key ? { ...r, state, updatedAt: Date.now() } : r));
}

/** Clear only the matching record (journal-confirmed definite rejection). */
export function clearProviderSwapIdempotency(
  storage: ProviderSwapStorage,
  fingerprint: string,
  key: string,
): void {
  const records = loadProviderSwapIdempotencyRecords(storage)
    .filter((r) => !(r.fingerprint === fingerprint && r.key === key));
  if (records.length) saveRecords(storage, records);
  else try { storage.removeItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY); } catch { /* noop */ }
}

/**
 * Definite rejection = journal-confirmed failed_definite or explicit
 * orderCreated:false + retrySafe:true. Everything else after submit —
 * 5xx, non-JSON, timeout — is unknown: preserve the key, never mint a
 * new one for the same intent (FE-05).
 */
export function classifyProviderSwapCreateOutcome(
  status: number,
  data: any,
): "definite-rejection" | "unknown" {
  // FE-R02: auth/conflict/throttle never prove non-creation — preserve key.
  if ([401, 403, 409, 429].includes(status)) return "unknown";
  // Journal-confirmed definite state, or explicit server guarantee that
  // no order was created and retry is safe (pre-journal validation/gate).
  if (data?.intent_state === "failed_definite") return "definite-rejection";
  if (data?.orderCreated === false && data?.retrySafe === true) return "definite-rejection";
  return "unknown";
}

export const PROVIDER_SWAP_UNKNOWN_OUTCOME_MESSAGE =
  "The submission outcome is unknown — the order may or may not have been created. " +
  "Do not send funds. Retrying the exact same swap reuses the same swap key, so it cannot duplicate the order.";

// ─── Created-response validation (FE-06) ─────────────────────────────────────

function amountsMatch(expected: string, actual: unknown): boolean {
  const a = Number(expected);
  const b = Number(actual);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= Math.max(1e-12, Math.abs(a) * 1e-9);
}

function addressesMatch(expected: string, actual: unknown): boolean {
  const got = String(actual ?? "").trim();
  if (!got) return false;
  if (isEvmAddress(expected) && isEvmAddress(got)) {
    return expected.toLowerCase() === got.toLowerCase();
  }
  return expected.trim() === got;
}

/**
 * Validate a created-order response against the signed intent before any
 * deposit address/QR is shown. Any mismatch: do not send funds, and the
 * idempotency key is preserved for recovery (FE-06).
 */
export function validateProviderSwapCreatedResponse(
  input: ProviderSwapCreateInput,
  data: any,
): { ok: true } | { ok: false; error: string } {
  const fail = (error: string) => ({
    ok: false as const,
    error: `Provider returned an order that does not match your signed swap (${error}). Do not send funds.`,
  });
  if (!data || typeof data !== "object") return fail("empty response");

  const txId = String(data.transaction_id ?? "").trim();
  if (!txId || txId.length > 128 || /\s/.test(txId)) return fail("missing transaction id");

  const depositCheck = validateProviderSwapAddress(String(data.deposit ?? ""), input.networkFrom);
  if (!depositCheck.ok) return fail("invalid deposit address for the source network");

  const intentState = String(data.intent_state ?? "").toLowerCase();
  if (intentState !== "created" && intentState !== "wait") {
    return fail(`unexpected intent state "${intentState || "missing"}"`);
  }
  if (String(data.coin_from ?? "").toUpperCase() !== input.coinFrom.toUpperCase()) {
    return fail("coin_from mismatch");
  }
  if (String(data.coin_to ?? "").toUpperCase() !== input.coinTo.toUpperCase()) {
    return fail("coin_to mismatch");
  }
  if (!data.coin_from_network ||
      canonicalProviderSwapNetwork(data.coin_from_network) !== canonicalProviderSwapNetwork(input.networkFrom)) {
    return fail("source network missing/mismatch");
  }
  if (!data.coin_to_network ||
      canonicalProviderSwapNetwork(data.coin_to_network) !== canonicalProviderSwapNetwork(input.networkTo)) {
    return fail("destination network missing/mismatch");
  }
  if (!amountsMatch(input.amount, data.deposit_amount)) return fail("deposit amount mismatch");
  if (!addressesMatch(input.recipient, data.withdrawal)) return fail("recipient mismatch");
  if (!data.best_venue || String(data.best_venue).toLowerCase() !== input.venue.toLowerCase()) {
    return fail("venue missing/mismatch");
  }
  if (!addressesMatch(input.refundAddress, data.refund_address)) return fail("refund address mismatch");
  if (String(data.idempotency_key ?? "") !== input.idempotencyKey) return fail("idempotency key mismatch");
  const accepted = Number(data.accepted_output ?? data.withdrawal_amount);
  if (!(accepted > 0)) return fail("accepted output missing");
  const floor = Number(input.minReceived || data.min_received);
  if (floor > 0 && accepted < floor) return fail("accepted output below min-received");
  if (input.minReceived && !amountsMatch(input.minReceived, data.min_received)) {
    return fail("min-received mismatch");
  }
  return { ok: true };
}

/** Truthful foreground message for gated / cap / allowlist / quote errors. */
export function providerSwapErrorMessage(status: number, data: any): string {
  const code = String(data?.code ?? "");
  if (status === 503 || code.includes("DISABLED") || code.includes("GATED")) {
    return "Provider swap execution is disabled. Estimates are comparison only; no order or deposit address was created.";
  }
  if (code.includes("ALLOWLIST") || code.includes("NOT_IN_ROLLOUT") || status === 403) {
    return "This wallet is not allowlisted for provider swaps yet. No order was created.";
  }
  if (code.includes("CAP") || code.includes("LIMIT")) {
    return `Swap cap reached (pilot caps $25/order, $50/day). ${data?.error ?? ""}`.trim();
  }
  if (status === 410) return "Legacy swap status is disabled. Use sign-to-refresh status on the order.";
  return String(data?.error ?? "Failed to create exchange. No deposit address was created.");
}

export const PROVIDER_SWAP_DISCLOSURE =
  "Provider swap unavailable: LetsExchange ceased operations on 1 Oct 2026 and is closed, so it is not a live venue. " +
  "Swap stays gated off until a replacement provider is wired and re-audited. When enabled, a custodial third-party " +
  "provider receives your deposit at its deposit address, not wallet-to-wallet. A8 is not provider-supported — " +
  "trade A8/ETH on the Trade tab. Pilot caps $25/order and $50/day, allowlisted wallets only.";
