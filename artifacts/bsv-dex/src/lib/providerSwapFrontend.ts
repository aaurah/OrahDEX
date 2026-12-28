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
  /** Explicit user-entered min-received floor (PS-R10); never derived. */
  minReceived: string;
  /** Exact signed asset identities (PS-R07). */
  assetFrom: string;
  assetTo: string;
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

// ─── Exact asset identity (PS-R07) ───────────────────────────────────────────
// Mirror of the server registry: chain + contract + decimals + venue
// provider asset. A fake/custom/Reown token sharing a symbol can never
// produce a matching identity, and funding uses only this registry.
export interface ProviderSwapAssetIdentity {
  venue: string; coin: string; network: string;
  chainId: number | null; contractAddress: string | null;
  decimals: number; providerAsset: string; providerNetwork: string | null;
}
const ASSET_BASE: Record<string, { chainId: number | null; contractAddress: string | null; decimals: number }> = {
  "BTC:BTC": { chainId: null, contractAddress: null, decimals: 8 },
  "ETH:ETH": { chainId: 1, contractAddress: null, decimals: 18 },
  "BSV:BSV": { chainId: null, contractAddress: null, decimals: 8 },
  "BNB:BEP20": { chainId: 56, contractAddress: null, decimals: 18 },
  "SOL:SOL": { chainId: null, contractAddress: null, decimals: 9 },
  "ADA:ADA": { chainId: null, contractAddress: null, decimals: 6 },
  "DOGE:DOGE": { chainId: null, contractAddress: null, decimals: 8 },
  "AVAX:AVAX": { chainId: 43114, contractAddress: null, decimals: 18 },
  "MATIC:POL": { chainId: 137, contractAddress: null, decimals: 18 },
  "POL:POL": { chainId: 137, contractAddress: null, decimals: 18 },
  "USDT:ERC20": { chainId: 1, contractAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6 },
  "USDC:ERC20": { chainId: 1, contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6 },
  "LINK:ERC20": { chainId: 1, contractAddress: "0x514910771af9ca656af840dff83e8264ecf986ca", decimals: 18 },
  "UNI:ERC20": { chainId: 1, contractAddress: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", decimals: 18 },
  "DAI:ERC20": { chainId: 1, contractAddress: "0x6b175474e89094c44da98b954eedeac495271d0f", decimals: 18 },
  "WBTC:ERC20": { chainId: 1, contractAddress: "0x2260fac5e5542a773aa44fbcdf7c193bc2c599", decimals: 8 },
};
const VENUE_ASSETS: Record<string, Record<string, string>> = {
  simpleswap: {
    "BTC:BTC": "btc", "ETH:ETH": "eth", "BSV:BSV": "bsv", "BNB:BEP20": "bnb-bsc",
    "SOL:SOL": "sol", "ADA:ADA": "ada", "DOGE:DOGE": "doge", "AVAX:AVAX": "avaxc",
    "MATIC:POL": "pol", "POL:POL": "pol", "USDT:ERC20": "usdterc20",
    "USDC:ERC20": "usdc", "LINK:ERC20": "link", "UNI:ERC20": "uni",
    "DAI:ERC20": "dai", "WBTC:ERC20": "wbtc",
  },
  changelly: {
    "ETH:ETH": "eth", "USDT:ERC20": "usdt20", "USDC:ERC20": "usdc",
    "LINK:ERC20": "link", "UNI:ERC20": "uni", "BTC:BTC": "btc",
    "SOL:SOL": "sol", "DOGE:DOGE": "doge", "ADA:ADA": "ada",
    "DAI:ERC20": "dai", "WBTC:ERC20": "wbtc",
  },
  changenow: {
    "ETH:ETH": "eth", "USDT:ERC20": "usdt", "USDC:ERC20": "usdc",
    "LINK:ERC20": "link", "UNI:ERC20": "uni", "BTC:BTC": "btc",
    "SOL:SOL": "sol", "DOGE:DOGE": "doge", "ADA:ADA": "ada",
    "DAI:ERC20": "dai", "WBTC:ERC20": "wbtc",
  },
};
const CHANGENOW_NETWORKS: Record<string, string> = {
  "ETH:ETH": "eth", "USDT:ERC20": "eth", "USDC:ERC20": "eth",
  "LINK:ERC20": "eth", "UNI:ERC20": "eth", "BTC:BTC": "btc",
  "SOL:SOL": "sol", "DOGE:DOGE": "doge", "ADA:ADA": "ada",
  "DAI:ERC20": "eth", "WBTC:ERC20": "eth",
};
export function providerSwapAssetIdentity(
  venue: string, coin: string, network?: string | null,
): ProviderSwapAssetIdentity | null {
  const v = String(venue ?? "").toLowerCase();
  const c = String(coin ?? "").toUpperCase();
  const n = String(network ?? "").toUpperCase();
  const base = ASSET_BASE[`${c}:${n}`];
  const providerAsset = VENUE_ASSETS[v]?.[`${c}:${n}`];
  if (!base || !providerAsset) return null;
  return { venue: v, coin: c, network: n, ...base, providerAsset,
    providerNetwork: v === "changenow" ? (CHANGENOW_NETWORKS[`${c}:${n}`] ?? null) : null };
}
export function providerSwapAssetIdentityString(
  venue: string, coin: string, network?: string | null,
): string | null {
  const id = providerSwapAssetIdentity(venue, coin, network);
  if (!id) return null;
  return [id.venue, id.coin, id.network, id.chainId ?? "-",
    id.contractAddress ?? "-", id.decimals, id.providerAsset,
    id.providerNetwork ?? "-"].join("|");
}
/**
 * Identity for a selected catalog/Reown coin. Any contract/chain/decimals
 * the coin carries must match the verified registry exactly; a mismatch
 * (fake/custom substitution) returns null and creation fails closed.
 */
export function providerSwapCoinAssetIdentity(venue: string, coin: any): string | null {
  if (!coin || typeof coin !== "object") return null;
  const id = providerSwapAssetIdentity(venue, coin.symbol, coin.network);
  if (!id) return null;
  const rawAddress = String(coin.tokenAddress ?? coin.contractAddress ?? "").trim();
  const caip = rawAddress.match(/^eip155:(\d+):(0x[0-9a-fA-F]{40})$/);
  const coinContract = caip ? caip[2] : rawAddress;
  const coinChain = caip ? Number(caip[1])
    : (coin.chainId != null ? Number(coin.chainId) : null);
  const coinDecimals = coin.tokenDecimals ?? coin.decimals;
  if (coinContract) {
    if (!id.contractAddress
        || coinContract.toLowerCase() !== id.contractAddress.toLowerCase()) return null;
  }
  if (coinChain != null && coinChain !== id.chainId) return null;
  if (coinDecimals != null && Number(coinDecimals) !== id.decimals) return null;
  // Unverified-source coins must carry the exact contract to be trusted.
  if (coin.tokenSource === "reown" && id.contractAddress && !coinContract) return null;
  return providerSwapAssetIdentityString(venue, coin.symbol, coin.network);
}
/** Wallet funding token: verified registry only, never custom/Reown lists. */
export function providerSwapFundingToken(
  venue: string, coin: string, network?: string | null,
): { chainId: number; contractAddress: string | null; decimals: number; native: boolean } | null {
  const id = providerSwapAssetIdentity(venue, coin, network);
  if (!id || id.chainId == null) return null;
  return { chainId: id.chainId, contractAddress: id.contractAddress,
    decimals: id.decimals, native: id.contractAddress == null };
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
    input.assetFrom,
    input.assetTo,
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
    // PS-R10: explicit user floor, always sent and proof-bound.
    min_received: input.minReceived,
    asset_from: input.assetFrom,
    asset_to: input.assetTo,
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
    assetFrom: input.assetFrom,
    assetTo: input.assetTo,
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

export class ProviderSwapStorageError extends Error {
  constructor(message = "Provider swap recovery storage is unavailable or corrupted. Nothing was signed or submitted.") {
    super(message);
    this.name = "ProviderSwapStorageError";
  }
}

/**
 * FE-R01/FE-R06: owner-scoped collection; unresolved records are never
 * overwritten. Storage read/parse failure fails closed (throws) — it
 * never reads as "no records", which would mint a duplicate key.
 */
export function loadProviderSwapIdempotencyRecords(
  storage: ProviderSwapStorage,
): ProviderSwapIdempotencyRecord[] {
  let raw: string | null;
  let legacy: string | null;
  try {
    raw = storage.getItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY);
    legacy = raw ? null : storage.getItem(LEGACY_STORAGE_KEY);
  } catch { throw new ProviderSwapStorageError(); }
  if (raw) {
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { throw new ProviderSwapStorageError(); }
    if (!Array.isArray(parsed) || !parsed.every(validRecord)) {
      throw new ProviderSwapStorageError();
    }
    return parsed;
  }
  if (legacy) {
    let parsed: any;
    try { parsed = JSON.parse(legacy); } catch { throw new ProviderSwapStorageError(); }
    if (!validRecord(parsed)) throw new ProviderSwapStorageError();
    return [parsed];
  }
  return [];
}

function saveRecords(storage: ProviderSwapStorage, records: ProviderSwapIdempotencyRecord[]): void {
  // Prune resolved only; unresolved recovery records are kept indefinitely.
  const unresolved = records.filter((r) => r.state !== "resolved");
  const resolved = records.filter((r) => r.state === "resolved").slice(-20);
  const serialized = JSON.stringify([...unresolved, ...resolved]);
  try {
    storage.setItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY, serialized);
    // FE-R06: verify the write landed; a silent no-op storage fails closed
    // before any signature/submission can rely on the persisted key.
    if (storage.getItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY) !== serialized) {
      throw new ProviderSwapStorageError();
    }
  } catch (err) {
    if (err instanceof ProviderSwapStorageError) throw err;
    throw new ProviderSwapStorageError();
  }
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
  else {
    try {
      storage.removeItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY);
      if (storage.getItem(PROVIDER_SWAP_IDEMPOTENCY_STORAGE_KEY) != null) {
        throw new ProviderSwapStorageError();
      }
    } catch (err) {
      if (err instanceof ProviderSwapStorageError) throw err;
      throw new ProviderSwapStorageError();
    }
  }
}

/**
 * FE-R06: a submitted idempotency key is cleared ONLY on a journal
 * definite terminal state. orderCreated/retrySafe claims, gate/validation
 * errors, 5xx, non-JSON and timeouts never prove the journal state, so
 * the key is preserved and the same intent reuses it (FE-05).
 */
export const PROVIDER_SWAP_DEFINITE_TERMINAL_STATES = [
  "failed_definite", "terminal_settled", "terminal_failed",
] as const;
export function classifyProviderSwapCreateOutcome(
  _status: number,
  data: any,
): "definite-rejection" | "unknown" {
  if (PROVIDER_SWAP_DEFINITE_TERMINAL_STATES.includes(data?.intent_state)) {
    return "definite-rejection";
  }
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
  // PS-R07: exact signed asset identities must echo back.
  if (String(data.asset_from ?? "") !== input.assetFrom) return fail("source asset identity mismatch");
  if (String(data.asset_to ?? "") !== input.assetTo) return fail("destination asset identity mismatch");
  if (data.owner_wallet
      && String(data.owner_wallet).toLowerCase() !== input.ownerWallet.toLowerCase()) {
    return fail("owner mismatch");
  }
  // PS-R10/FE-R07: provider-confirmed expiry must be present and future.
  const expiresAt = Number(data.quote_expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return fail("funding expiry missing or expired");
  }
  const accepted = Number(data.accepted_output ?? data.withdrawal_amount);
  if (!(accepted > 0)) return fail("accepted output missing");
  const floor = Number(input.minReceived);
  if (!(floor > 0)) return fail("explicit min-received missing");
  if (accepted < floor) return fail("accepted output below min-received");
  if (!amountsMatch(input.minReceived, data.min_received)) {
    return fail("min-received mismatch");
  }
  return { ok: true };
}

// ─── Historical deposit instructions (FE-R07) ───────────────────────────────

export const PROVIDER_SWAP_FUNDABLE_STATUSES = [
  "wait", "waiting", "pending", "new", "awaiting_deposit", "awaiting-deposit",
] as const;
/** Fresh status evidence is only usable briefly after it was checked. */
export const PROVIDER_SWAP_FRESH_STATUS_MAX_AGE_MS = 60_000;

export interface HistoricalDepositDecision {
  allowed: boolean;
  reason: string;
  deposit: string | null;
  depositExtraId: string | null;
  expiresAt: number | null;
}

/**
 * FE-R07: historical (localStorage) deposit instructions may be copied or
 * funded only after a fresh owner-bound status check confirms: connected
 * wallet == entry owner == fresh owner, intent created, provider status
 * fundable, funding expiry in the future, and the fresh deposit/amount/
 * asset match the historical entry. A wallet switch invalidates the
 * decision immediately because connectedOwner no longer matches.
 */
export function evaluateHistoricalProviderSwapDeposit(
  entry: any,
  fresh: any,
  connectedOwner: string | null | undefined,
  now = Date.now(),
): HistoricalDepositDecision {
  const deny = (reason: string): HistoricalDepositDecision =>
    ({ allowed: false, reason, deposit: null, depositExtraId: null, expiresAt: null });
  if (!entry?.transaction_id || !entry?.idempotency_key || !entry?.owner_wallet) {
    return deny("This entry has no owner-bound swap key. Do not send funds.");
  }
  const connected = String(connectedOwner ?? "").trim().toLowerCase();
  if (!connected || connected !== String(entry.owner_wallet).toLowerCase()) {
    return deny("Connect the wallet that created this swap, then refresh status (sign once) before copying or funding. Do not send funds.");
  }
  if (!fresh || typeof fresh !== "object") {
    return deny("Refresh status (sign once) to verify this deposit before copying or funding. Do not send funds yet.");
  }
  const checkedAt = Number(fresh.checked_at);
  if (!Number.isFinite(checkedAt) || now - checkedAt > PROVIDER_SWAP_FRESH_STATUS_MAX_AGE_MS
      || checkedAt > now + 60_000) {
    return deny("Status evidence is stale. Refresh status (sign once) again before copying or funding.");
  }
  if (String(fresh.transaction_id ?? "") !== String(entry.transaction_id)
      || String(fresh.idempotency_key ?? "") !== String(entry.idempotency_key)
      || String(fresh.owner_wallet ?? "").toLowerCase() !== connected) {
    return deny("Fresh status does not match this entry and wallet. Do not send funds.");
  }
  if (String(fresh.intent_state ?? "").toLowerCase() !== "created"
      || fresh.funding_allowed !== true
      || !PROVIDER_SWAP_FUNDABLE_STATUSES.includes(
        String(fresh.status ?? "").trim().toLowerCase() as never)) {
    return deny("This swap is not in a fundable state. Do not send funds.");
  }
  const expiresAt = Number(fresh.funding_expires_at ?? fresh.quote_expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return deny("This swap's funding window has expired. Do not send funds.");
  }
  const deposit = String(fresh.deposit ?? "").trim();
  if (!deposit || (entry.deposit && deposit !== String(entry.deposit).trim())) {
    return deny("Fresh deposit address does not match this entry. Do not send funds.");
  }
  if (entry.deposit_amount != null && !amountsMatch(String(entry.deposit_amount), fresh.deposit_amount)) {
    return deny("Fresh deposit amount does not match this entry. Do not send funds.");
  }
  if (entry.asset_from && String(fresh.asset_from ?? "") !== String(entry.asset_from)) {
    return deny("Fresh asset identity does not match this entry. Do not send funds.");
  }
  if (entry.asset_to && String(fresh.asset_to ?? "") !== String(entry.asset_to)) {
    return deny("Fresh asset identity does not match this entry. Do not send funds.");
  }
  return { allowed: true, reason: "", deposit,
    depositExtraId: fresh.deposit_extra_id ?? null, expiresAt };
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
