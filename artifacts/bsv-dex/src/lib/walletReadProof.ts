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
type WalletReadProof = { sig: string; nonce: string; expiresAt: number };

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

// In-memory only, by design: the signed proof is a short-lived bearer
// credential, so it is never persisted to localStorage/sessionStorage and its
// server TTL is never extended client-side. A refresh therefore needs one
// explicit sign — but only when the user asks to see the data.
const proofCache = new Map<string, WalletReadProof>();

function proofCacheKey(walletAddress: string, scope: WalletReadScope): string {
  return `${scope}:${walletAddress.toLowerCase()}`;
}

function cachedProof(walletAddress: string, scope: WalletReadScope): WalletReadProof | null {
  const cached = proofCache.get(proofCacheKey(walletAddress, scope));
  if (cached && cached.expiresAt > Math.floor(Date.now() / 1000) + 10) return cached;
  return null;
}

/** True while a previously signed proof for this wallet+scope is still valid. */
export function hasValidWalletReadProof(walletAddress: string, scope: WalletReadScope): boolean {
  return cachedProof(walletAddress, scope) !== null;
}

/** Expiry (unix seconds) of the cached proof, or null when none is valid. */
export function walletReadProofExpiresAt(walletAddress: string, scope: WalletReadScope): number | null {
  return cachedProof(walletAddress, scope)?.expiresAt ?? null;
}

export async function getWalletReadProof(
  walletAddress: string,
  scope: WalletReadScope,
  signMessage: (message: string) => Promise<string>,
  signal?: AbortSignal,
  options?: { allowSign?: boolean },
): Promise<WalletReadProof> {
  const cached = cachedProof(walletAddress, scope);
  if (cached) return cached;
  if (options?.allowSign === false) throw new WalletReadProofRequiredError();

  // Dedupe concurrent requests for the same wallet+scope so duplicate
  // effects/taps produce one signature prompt, through the single sign queue.
  return dedupeWalletSign(`read-proof:${proofCacheKey(walletAddress, scope)}`, async () => {
    const stillCached = cachedProof(walletAddress, scope);
    if (stillCached) return stillCached;
    const params = new URLSearchParams({ walletAddress, scope });
    const challengeResponse = await fetch(`${API_BASE}/account/read-challenge?${params}`, {
      cache: "no-store",
      signal,
    });
    const challenge = await challengeResponse.json();
    if (!challengeResponse.ok || typeof challenge.message !== "string" ||
        typeof challenge.nonce !== "string" || !Number.isSafeInteger(challenge.expiresAt)) {
      throw new Error("Wallet account-read challenge is unavailable.");
    }
    const proof = {
      sig: await signMessage(challenge.message),
      nonce: challenge.nonce,
      expiresAt: challenge.expiresAt as number,
    };
    proofCache.set(proofCacheKey(walletAddress, scope), proof);
    return proof;
  });
}

export async function getWalletReadQuery(
  walletAddress: string,
  scope: WalletReadScope,
  signMessage: (message: string) => Promise<string>,
  signal?: AbortSignal,
  options?: { allowSign?: boolean },
): Promise<URLSearchParams> {
  const proof = await getWalletReadProof(walletAddress, scope, signMessage, signal, options);
  return new URLSearchParams({
    walletAddress,
    sig: proof.sig,
    nonce: proof.nonce,
    expiresAt: String(proof.expiresAt),
  });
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

/**
 * Append an already-signed proof (orders or portfolio scope) to a private
 * read URL when one is cached. Never triggers a signature: background
 * polls and page loads stay prompt-free, and the server answers 401
 * (handled fail-soft by callers) until the user signs once elsewhere.
 */
export function withCachedWalletReadProof(url: string, walletAddress: string): string {
  const proof = cachedProof(walletAddress, "portfolio") ?? cachedProof(walletAddress, "orders");
  if (!proof) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}sig=${encodeURIComponent(proof.sig)}&nonce=${proof.nonce}&expiresAt=${proof.expiresAt}`;
}
