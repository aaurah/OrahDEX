import { randomBytes } from "node:crypto";
import { verifyWalletMessageSignature } from "./walletAuth.js";

export type WalletReadScope =
  | "orders"
  | "deposit-history"
  | "deposit-pending"
  | "stripe-orders"
  | "stripe-order-status";

const READ_PROOF_TTL_SECONDS = 5 * 60;

function normalizeWallet(walletAddress: string): string {
  const wallet = walletAddress.trim();
  return /^0x[0-9a-fA-F]{40}$/.test(wallet) ? wallet.toLowerCase() : wallet;
}

export function walletReadMessage(
  walletAddress: string,
  scope: WalletReadScope,
  nonce: string,
  expiresAt: number,
): string {
  return [
    "OrahDEX account read authorization",
    `scope: ${scope}`,
    `wallet: ${normalizeWallet(walletAddress)}`,
    `expiresAt: ${expiresAt}`,
    `nonce: ${nonce}`,
  ].join("\n");
}

export function issueWalletReadChallenge(
  walletAddress: string,
  scope: WalletReadScope,
  now = Date.now(),
) {
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = Math.floor(now / 1000) + READ_PROOF_TTL_SECONDS;
  return {
    nonce,
    expiresAt,
    message: walletReadMessage(walletAddress, scope, nonce, expiresAt),
  };
}

export function verifyWalletReadProof(params: {
  walletAddress: string;
  scope: WalletReadScope;
  nonce: string;
  expiresAt: number;
  signature: string;
  now?: number;
}): void {
  const { walletAddress, scope, nonce, expiresAt, signature } = params;
  const nowSeconds = Math.floor((params.now ?? Date.now()) / 1000);
  if (!/^[a-f0-9]{32}$/i.test(nonce) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= nowSeconds ||
      expiresAt > nowSeconds + READ_PROOF_TTL_SECONDS + 5) {
    throw new Error("Invalid or expired account-read proof.");
  }
  verifyWalletMessageSignature(
    walletAddress,
    walletReadMessage(walletAddress, scope, nonce, expiresAt),
    signature,
  );
}
