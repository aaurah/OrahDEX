import { API_BASE } from "./api";
import { signWalletMessage } from "./tradeAuth";
import { signBsvChallengeFromAddress } from "./walletSigner";
import type { WalletNetwork } from "@/store/useWalletStore";

export type WalletReadScope =
  | "orders"
  | "deposit-history"
  | "deposit-pending"
  | "stripe-orders"
  | "stripe-order-status";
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

export async function signWalletReadMessage(
  address: string,
  network: WalletNetwork,
  provider: string | null | undefined,
  message: string,
): Promise<string> {
  if (network === "evm") return signWalletMessage(address, provider ?? undefined, message);
  if (network === "bsv" || network === "bsv-test") {
    return signBsvChallengeFromAddress(address, message);
  }
  if (network === "sol") {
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
  }
  throw new Error("Signed account reads are not supported by this wallet network.");
}
