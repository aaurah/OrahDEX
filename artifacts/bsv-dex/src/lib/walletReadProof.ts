import { API_BASE } from "./api";
import { signWalletMessage } from "./tradeAuth";
import { signBsvChallengeFromAddress } from "./walletSigner";
import { dedupeWalletSign, runWalletSignExclusive } from "./walletSignQueue";
import type { WalletNetwork } from "@/store/useWalletStore";

export type WalletReadScope =
  | "orders"
  | "deposit-history"
  | "deposit-pending"
  | "stripe-orders"
  | "stripe-order-status"
  | "portfolio";
type WalletReadProof = { sig: string; bundleId: string; nonce: string; expiresAt: number };
type WalletReadBundle = { sig: string; bundleId: string; expiresAt: number; nonces: string[] };

/**
 * Thrown when a read needs a fresh signature but the caller forbade signing
 * (e.g. a background poll or page-load query). Callers surface an explicit
 * "sign once" action instead of popping the wallet on refresh.
 */
export class WalletReadProofRequiredError extends Error {
  constructor() {
    super("Sign once to view your account data.");
    this.name = "WalletReadProofRequiredError";
  }
}

// In-memory only, by design: a signed bundle is a short-lived bearer
// credential, so it is never persisted to localStorage/sessionStorage and
// its server TTL is never extended client-side. One explicit sign mints a
// bundle of single-use nonces for one scope (R30 T3a): each request spends
// one nonce via headers, so a captured proof cannot be replayed and an
// "orders" bundle never unlocks "portfolio" reads. A refresh therefore
// needs one explicit sign — but only when the user asks to see the data;
// page loads/polls spend cached nonces or stay empty, never pop a prompt.
const bundleCache = new Map<string, WalletReadBundle>();

function proofCacheKey(walletAddress: string, scope: WalletReadScope): string {
  // Only EVM addresses fold case; BSV/Solana base58 is case-sensitive.
  const wallet = /^0x[0-9a-fA-F]{40}$/.test(walletAddress)
    ? walletAddress.toLowerCase() : walletAddress;
  return `${scope}:${wallet}`;
}

function cachedBundle(
  walletAddress: string, scope: WalletReadScope, minRemainingSeconds = 10,
): WalletReadBundle | null {
  const key = proofCacheKey(walletAddress, scope);
  const cached = bundleCache.get(key);
  if (cached && cached.nonces.length > 0 &&
      cached.expiresAt > Math.floor(Date.now() / 1000) + minRemainingSeconds) return cached;
  if (cached) bundleCache.delete(key);
  return null;
}

/** Spend one single-use nonce from the cached bundle, if any. */
function spendCachedProof(
  walletAddress: string, scope: WalletReadScope, minRemainingSeconds = 10,
): WalletReadProof | null {
  const bundle = cachedBundle(walletAddress, scope, minRemainingSeconds);
  if (!bundle) return null;
  const nonce = bundle.nonces.shift();
  if (!nonce) return null;
  return { sig: bundle.sig, bundleId: bundle.bundleId, nonce, expiresAt: bundle.expiresAt };
}

/** True while a previously signed bundle for this wallet+scope has nonces left. */
export function hasValidWalletReadProof(walletAddress: string, scope: WalletReadScope): boolean {
  return cachedBundle(walletAddress, scope) !== null;
}

/** Expiry (unix seconds) of the cached bundle, or null when none is valid. */
export function walletReadProofExpiresAt(walletAddress: string, scope: WalletReadScope): number | null {
  return cachedBundle(walletAddress, scope)?.expiresAt ?? null;
}

/** Headers for one single-use proof. Proofs never travel in the URL. */
export function walletReadHeaders(proof: WalletReadProof): Record<string, string> {
  return {
    "x-wallet-read-sig": proof.sig,
    "x-wallet-read-bundle": proof.bundleId,
    "x-wallet-read-nonce": proof.nonce,
    "x-wallet-read-expires": String(proof.expiresAt),
  };
}

export async function getWalletReadProof(
  walletAddress: string,
  scope: WalletReadScope,
  signMessage: (message: string) => Promise<string>,
  signal?: AbortSignal,
  options?: { allowSign?: boolean },
): Promise<WalletReadProof> {
  const cached = spendCachedProof(walletAddress, scope);
  if (cached) return cached;
  if (options?.allowSign === false) throw new WalletReadProofRequiredError();

  // Dedupe concurrent sign-once requests for the same wallet+scope so
  // duplicate effects/taps produce one signature prompt, through the
  // single sign queue. Each caller then spends a distinct nonce.
  await dedupeWalletSign(`read-proof:${proofCacheKey(walletAddress, scope)}`, async () => {
    if (cachedBundle(walletAddress, scope)) return;
    const params = new URLSearchParams({ walletAddress, scope });
    const challengeResponse = await fetch(`${API_BASE}/account/read-challenge?${params}`, {
      cache: "no-store",
      signal,
    });
    const challenge = await challengeResponse.json();
    if (!challengeResponse.ok || typeof challenge.message !== "string" ||
        typeof challenge.bundleId !== "string" || !Array.isArray(challenge.nonces) ||
        challenge.nonces.length === 0 ||
        !challenge.nonces.every((n: unknown) => typeof n === "string") ||
        !Number.isSafeInteger(challenge.expiresAt)) {
      throw new Error("Wallet account-read challenge is unavailable.");
    }
    bundleCache.set(proofCacheKey(walletAddress, scope), {
      sig: await signMessage(challenge.message),
      bundleId: challenge.bundleId,
      expiresAt: challenge.expiresAt as number,
      nonces: [...challenge.nonces],
    });
  });
  // Freshly signed bundle: spend even inside the usual expiry buffer.
  const proof = spendCachedProof(walletAddress, scope, 0);
  if (!proof) throw new WalletReadProofRequiredError();
  return proof;
}

/**
 * Headers spending one cached single-use proof for `scope`, or {} when no
 * bundle is cached. Never triggers a signature: background polls and page
 * loads stay prompt-free, and the server answers 401 (handled fail-soft
 * by callers) until the user signs once on an explicit action.
 */
export function cachedWalletReadHeaders(
  walletAddress: string,
  scope: WalletReadScope = "portfolio",
): Record<string, string> {
  if (!walletAddress) return {};
  const proof = spendCachedProof(walletAddress, scope);
  return proof ? walletReadHeaders(proof) : {};
}

export async function signWalletReadMessage(
  address: string,
  network: WalletNetwork,
  provider: string | null | undefined,
  message: string,
): Promise<string> {
  // EVM signing is already serialised inside signWalletMessage; BSV (PIN
  // prompt) and Solana prompts join the same queue here.
  if (network === "evm") return signWalletMessage(address, provider ?? undefined, message);
  if (network === "bsv" || network === "bsv-test") {
    return runWalletSignExclusive(() => signBsvChallengeFromAddress(address, message));
  }
  if (network === "sol") {
    return runWalletSignExclusive(async () => {
      const solana = (window as any).solana ?? (window as any).phantom?.solana;
      if (!solana?.signMessage) throw new Error("The connected Solana wallet cannot sign account-read messages.");
      const connectedAddress = solana.publicKey?.toString?.();
      if (connectedAddress && connectedAddress !== address) {
        throw new Error("The connected Solana account changed. Reconnect and try again.");
      }
      const signed = await solana.signMessage(new TextEncoder().encode(message), "utf8");
      const bytes = signed?.signature ?? signed;
      if (!(bytes instanceof Uint8Array)) throw new Error("The wallet returned an unsupported signature.");
      return btoa(String.fromCharCode(...bytes));
    });
  }
  throw new Error("Signed account reads are not supported by this wallet network.");
}
