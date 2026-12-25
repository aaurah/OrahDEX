import { API_BASE } from "./api";

export type WalletReadScope =
  | "orders"
  | "deposit-history"
  | "deposit-pending";
type WalletReadProof = { sig: string; nonce: string; expiresAt: number };

const proofCache = new Map<string, WalletReadProof>();

export async function getWalletReadProof(
  walletAddress: string,
  scope: WalletReadScope,
  signMessage: (message: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<WalletReadProof> {
  const cacheKey = `${scope}:${walletAddress.toLowerCase()}`;
  const cached = proofCache.get(cacheKey);
  if (cached && cached.expiresAt > Math.floor(Date.now() / 1000) + 10) return cached;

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
  proofCache.set(cacheKey, proof);
  return proof;
}

export async function getWalletReadQuery(
  walletAddress: string,
  scope: WalletReadScope,
  signMessage: (message: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<URLSearchParams> {
  const proof = await getWalletReadProof(walletAddress, scope, signMessage, signal);
  return new URLSearchParams({
    walletAddress,
    sig: proof.sig,
    nonce: proof.nonce,
    expiresAt: String(proof.expiresAt),
  });
}
