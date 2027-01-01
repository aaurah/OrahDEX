import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { verifyWalletMessageSignature } from "./walletAuth.js";

export type WalletReadScope =
  | "orders"
  | "deposit-history"
  | "deposit-pending"
  | "stripe-orders"
  | "stripe-order-status"
  | "portfolio";

/**
 * R30 T3a — headers-only, single-use, scope-bound wallet read proofs.
 *
 * One explicit sign-once action authorises a short-lived bundle of
 * single-use nonces for exactly one scope. The signed message binds the
 * wallet, scope, expiry, bundle id and the exact method+path patterns
 * that scope may read; scopes are not interchangeable and a proof minted
 * for one scope/path set cannot be replayed against another. Each nonce
 * is consumed on first successful use, so a captured proof cannot be
 * replayed even inside its 5-minute life. Proofs travel only in headers:
 * a proof in the query string is rejected outright (never ignored and
 * accepted via headers), because URLs leak into logs/history/proxies.
 *
 * Bundles live in process memory (no schema change): a restart or a
 * second instance simply invalidates outstanding proofs fail-closed and
 * the user signs once again on their next explicit action. Page loads
 * and polls never sign — they spend cached nonces or stay empty.
 */
const READ_PROOF_TTL_SECONDS = 5 * 60;
const NONCES_PER_BUNDLE = 256;
const MAX_OUTSTANDING_BUNDLES = 2_000;

/** Exact method+path patterns each scope may read (`:param` = one segment). */
export const WALLET_READ_SCOPE_PATHS: Record<WalletReadScope, readonly string[]> = {
  orders: [
    "GET /orders",
    "GET /orders/advanced",
    "GET /orders/escrow-locked",
    "GET /orders/:orderId",
  ],
  "deposit-history": ["GET /deposit/history"],
  "deposit-pending": ["GET /deposit/bsv-pending"],
  "stripe-orders": ["GET /stripe/orders"],
  "stripe-order-status": ["GET /stripe/order/:id"],
  portfolio: [
    "GET /portfolio",
    "GET /portfolio/risk",
    "GET /portfolio/Greeks",
    "GET /portfolio/scenario",
    "GET /balances",
    "GET /balances/:asset",
    "GET /wallet/transactions",
    "GET /futures/funding-payments",
    "GET /futures/positions",
    "GET /futures/margin/:walletAddress",
    "GET /options/positions",
    "GET /prediction/history/:wallet",
    "GET /staking/positions",
    "GET /lp/positions",
    "GET /liquidity",
    "GET /copy/my-positions",
    "GET /keeper/relayer-events",
    "GET /keeper/:address/earnings",
    "GET /keeper/:address/actions",
    "GET /trades/history",
    "GET /trade/settlements/:walletAddress",
    "GET /bsv-intent",
    "GET /bsv-intent/:id",
    "GET /evm-to-bsv-intent",
    "GET /evm-to-bsv-intent/:id",
    "GET /swaps/:swapId",
    "GET /settlement/evm/session/:id",
    "GET /settlement/evm/trade/:tradeId",
  ],
};

/** Literal-key lookup (no dynamic object indexing) for a scope's patterns. */
function scopePaths(scope: WalletReadScope): readonly string[] {
  switch (scope) {
    case "orders": return WALLET_READ_SCOPE_PATHS.orders;
    case "deposit-history": return WALLET_READ_SCOPE_PATHS["deposit-history"];
    case "deposit-pending": return WALLET_READ_SCOPE_PATHS["deposit-pending"];
    case "stripe-orders": return WALLET_READ_SCOPE_PATHS["stripe-orders"];
    case "stripe-order-status": return WALLET_READ_SCOPE_PATHS["stripe-order-status"];
    case "portfolio": return WALLET_READ_SCOPE_PATHS.portfolio;
  }
}

interface ReadProofBundle {
  wallet: string;
  scope: WalletReadScope;
  expiresAt: number;
  message: string;
  /** Server-only seed; issued nonces are HMACs of it, so capturing one
   *  proof reveals nothing about the remaining nonces. */
  seed: string;
  consumed: Set<number>;
}

const bundles = new Map<string, ReadProofBundle>();

function normalizeWallet(walletAddress: string): string {
  const wallet = typeof walletAddress === "string" ? walletAddress.trim() : "";
  return /^0x[0-9a-fA-F]{40}$/.test(wallet) ? wallet.toLowerCase() : wallet;
}

export function walletReadMessage(
  walletAddress: string,
  scope: WalletReadScope,
  bundleId: string,
  expiresAt: number,
): string {
  return [
    "OrahDEX account read authorization",
    `scope: ${scope}`,
    `wallet: ${normalizeWallet(walletAddress)}`,
    `expiresAt: ${expiresAt}`,
    `bundle: ${bundleId}`,
    `single-use proofs: ${NONCES_PER_BUNDLE}`,
    "allowed requests:",
    ...scopePaths(scope).map((p) => `  ${p}`),
    "This signature only authorizes the listed reads. It does not approve a transaction.",
  ].join("\n");
}

function nonceFor(bundleId: string, seed: string, index: number): string {
  const mac = createHmac("sha256", Buffer.from(seed, "hex"))
    .update(`${bundleId}:${index}`)
    .digest("hex")
    .slice(0, 32);
  return `${index}.${mac}`;
}

function pruneExpired(nowSeconds: number): void {
  for (const [id, bundle] of bundles) {
    if (bundle.expiresAt <= nowSeconds) bundles.delete(id);
  }
}

export function issueWalletReadChallenge(
  walletAddress: string,
  scope: WalletReadScope,
  now = Date.now(),
) {
  const wallet = normalizeWallet(walletAddress);
  if (!wallet || wallet.length > 128 || [...wallet].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code <= 0x20 || code === 0x7f || /\s/.test(ch);
  })) {
    throw new Error("Wallet authorization wallet is invalid.");
  }
  const nowSeconds = Math.floor(now / 1000);
  pruneExpired(nowSeconds);
  if (bundles.size >= MAX_OUTSTANDING_BUNDLES) {
    throw new Error("Too many wallet read challenges outstanding. Try again later.");
  }
  const bundleId = randomBytes(16).toString("hex");
  const seed = randomBytes(32).toString("hex");
  const expiresAt = nowSeconds + READ_PROOF_TTL_SECONDS;
  const message = walletReadMessage(wallet, scope, bundleId, expiresAt);
  bundles.set(bundleId, {
    wallet, scope, expiresAt, message, seed, consumed: new Set(),
  });
  return {
    bundleId,
    nonces: [...Array(NONCES_PER_BUNDLE).keys()].map(i => nonceFor(bundleId, seed, i)),
    expiresAt,
    scope,
    message,
  };
}

/** Canonical request path: mount-relative base + path, `/api` prefix stripped. */
function canonicalPath(req: { baseUrl?: unknown; path?: unknown; url?: unknown }): string {
  const base = typeof req.baseUrl === "string" ? req.baseUrl : "";
  let path = typeof req.path === "string" && req.path
    ? req.path
    : String(req.url ?? "").split("?")[0] ?? "";
  if (base && !path.startsWith(`${base}/`) && path !== base) path = `${base}${path}`;
  if (path === "/api") path = "/";
  else if (path.startsWith("/api/")) path = path.slice(4);
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path || "/";
}

function pathMatches(pattern: string, method: string, path: string): boolean {
  const [patternMethod, patternPath] = pattern.split(" ", 2) as [string, string];
  if (patternMethod !== method) return false;
  const want = patternPath.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return false;
  const gotSegments = got[Symbol.iterator]();
  return want.every((seg) => {
    const actual = gotSegments.next().value ?? "";
    return seg.startsWith(":") ? actual.length > 0 : seg === actual;
  });
}

export interface WalletReadProofRequest {
  method?: unknown;
  baseUrl?: unknown;
  path?: unknown;
  url?: unknown;
  query: Record<string, unknown>;
  headers: Record<string, unknown>;
}

const QUERY_PROOF_KEYS = ["sig", "nonce", "expiresAt", "bundleId"] as const;

/**
 * Verify and consume one single-use proof. Throws on any mismatch;
 * the nonce is consumed only after wallet, scope, method+path, expiry
 * and signature all check out, and consumption is atomic within the
 * process (check-and-add with no await in between), so concurrent
 * replays of the same nonce cannot both succeed.
 */
export function verifyWalletReadProof(
  req: WalletReadProofRequest,
  walletAddress: string,
  scope: WalletReadScope,
  now = Date.now(),
): void {
  // A bearer proof in the URL is rejected, not ignored: even a valid
  // header proof must not authenticate a request that also leaks one
  // into logs/history via the query string.
  for (const key of QUERY_PROOF_KEYS) {
    if (key in req.query) throw new Error("Wallet read proof must be sent in headers, never in the URL.");
  }
  const bundleId = String(req.headers["x-wallet-read-bundle"] ?? "");
  const nonce = String(req.headers["x-wallet-read-nonce"] ?? "");
  const signature = String(req.headers["x-wallet-read-sig"] ?? "");
  const expiresAt = Number(req.headers["x-wallet-read-expires"]);
  if (!/^[a-f0-9]{32}$/.test(bundleId) || !signature || signature.length > 1024 ||
      !Number.isSafeInteger(expiresAt)) {
    throw new Error("Invalid or expired account-read proof.");
  }
  const bundle = bundles.get(bundleId);
  const nowSeconds = Math.floor(now / 1000);
  if (!bundle || bundle.expiresAt <= nowSeconds) {
    if (bundle) bundles.delete(bundleId);
    throw new Error("Invalid or expired account-read proof.");
  }
  const method = String(req.method ?? "GET").toUpperCase();
  const path = canonicalPath(req);
  if (
    bundle.wallet !== normalizeWallet(walletAddress) ||
    bundle.scope !== scope ||
    bundle.expiresAt !== expiresAt ||
    !scopePaths(scope).some((pattern) => pathMatches(pattern, method, path))
  ) {
    throw new Error("Wallet read proof does not match this request.");
  }
  const match = /^(\d{1,3})\.([a-f0-9]{32})$/.exec(nonce);
  if (!match) throw new Error("Invalid or expired account-read proof.");
  const index = Number(match[1]);
  if (index >= NONCES_PER_BUNDLE || bundle.consumed.has(index)) {
    throw new Error("Wallet read proof was already used.");
  }
  const expected = nonceFor(bundleId, bundle.seed, index);
  const given = Buffer.from(nonce);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    throw new Error("Invalid or expired account-read proof.");
  }
  verifyWalletMessageSignature(bundle.wallet, bundle.message, signature);
  // Re-check after signature verification: no await above, but keep the
  // consume step explicitly atomic with its replay check.
  if (bundle.consumed.has(index)) throw new Error("Wallet read proof was already used.");
  bundle.consumed.add(index);
}

type ProofResponse = {
  setHeader(k: string, v: string): void;
  status(c: number): { json(b: unknown): void };
};

function deny(res: ProofResponse, scope: WalletReadScope): false {
  res.status(401).json({
    error: "Signed wallet ownership is required to read account data.",
    code: "WALLET_READ_PROOF_REQUIRED",
    instructions:
      `Request GET /account/read-challenge?scope=${scope}, sign its message once, and pass ` +
      "x-wallet-read-sig, x-wallet-read-bundle, x-wallet-read-nonce and x-wallet-read-expires " +
      "headers (never in the URL). Each nonce is single-use.",
  });
  return false;
}

/**
 * Express guard for private wallet reads. `scope` is required and exact:
 * an "orders" proof never unlocks a "portfolio" read or vice versa.
 */
export function requireWalletReadProof(
  req: WalletReadProofRequest,
  res: ProofResponse,
  walletAddress: string,
  scope: WalletReadScope,
): boolean {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    verifyWalletReadProof(req, walletAddress, scope);
    return true;
  } catch {
    return deny(res, scope);
  }
}

/**
 * Like requireWalletReadProof but for a record owned by one of several
 * wallets (e.g. either settlement party). Sends nothing on failure so
 * the caller can answer a uniform 404 for foreign and nonexistent ids.
 */
export function hasAnyWalletReadProof(
  req: WalletReadProofRequest,
  res: ProofResponse,
  wallets: string[],
  scope: WalletReadScope,
): boolean {
  res.setHeader("Cache-Control", "private, no-store");
  for (const walletAddress of wallets) {
    try {
      verifyWalletReadProof(req, walletAddress, scope);
      return true;
    } catch { /* try next party; nonce consumed only on success */ }
  }
  return false;
}

export function requireAnyWalletReadProof(
  req: WalletReadProofRequest,
  res: ProofResponse,
  wallets: string[],
  scope: WalletReadScope,
): boolean {
  if (hasAnyWalletReadProof(req, res, wallets, scope)) return true;
  return deny(res, scope);
}
