import { randomBytes } from "node:crypto";
import { verifyWalletMessageSignature } from "./walletAuth.js";

export type WalletReadScope =
  | "orders"
  | "deposit-history"
  | "deposit-pending"
  | "stripe-orders"
  | "stripe-order-status"
  | "portfolio";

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

/**
 * Express guard for private wallet reads (R27-2). Accepts a proof for any
 * listed scope so an existing "orders" sign-once also unlocks portfolio
 * reads for its 5-minute life — no extra wallet prompt. Returns false and
 * sends 401 when proof is missing/invalid. Proof may arrive as query
 * (existing clients) or headers (preferred, keeps it out of URLs/logs).
 * With headersOnly, query proof is ignored entirely: the proof is a
 * bearer credential and must not travel in a URL for that route.
 */
export function requireWalletReadProof(
  req: { query: Record<string, unknown>; headers: Record<string, unknown> },
  res: { setHeader(k: string, v: string): void; status(c: number): { json(b: unknown): void } },
  walletAddress: string,
  options?: { headersOnly?: boolean },
): boolean {
  res.setHeader("Cache-Control", "private, no-store");
  const headersOnly = options?.headersOnly === true;
  const sig = String(req.headers["x-wallet-read-sig"] ?? (headersOnly ? "" : req.query.sig ?? ""));
  const nonce = String(req.headers["x-wallet-read-nonce"] ?? (headersOnly ? "" : req.query.nonce ?? ""));
  const expiresAt = Number(req.headers["x-wallet-read-expires"] ?? (headersOnly ? NaN : req.query.expiresAt));
  // Always run the verifier (it throws on missing/invalid proof); literal
  // scopes only, caller-supplied scope strings never reach it.
  {
    try {
      verifyWalletReadProof({ walletAddress, scope: "portfolio", nonce, expiresAt, signature: sig });
      return true;
    } catch { /* fall through to orders scope */ }
    try {
      verifyWalletReadProof({ walletAddress, scope: "orders", nonce, expiresAt, signature: sig });
      return true;
    } catch { /* invalid proof */ }
  }
  res.status(401).json({
    error: "Signed wallet ownership is required to read account data.",
    code: "WALLET_READ_PROOF_REQUIRED",
    instructions: headersOnly
      ? "Request GET /account/read-challenge?scope=portfolio, sign its message, and pass x-wallet-read-sig, x-wallet-read-nonce, and x-wallet-read-expires headers (never in the URL)."
      : "Request GET /account/read-challenge?scope=portfolio, sign its message, and pass sig, nonce, and expiresAt.",
  });
  return false;
}

export function requireAnyWalletReadProof(req:{query:Record<string,unknown>;headers:Record<string,unknown>},res:{setHeader(k:string,v:string):void;status(c:number):{json(b:unknown):void}},wallets:string[]):boolean{
 res.setHeader("Cache-Control","private, no-store");
 const sig=String(req.headers["x-wallet-read-sig"]??req.query.sig??"");
 const nonce=String(req.headers["x-wallet-read-nonce"]??req.query.nonce??"");
 const expiresAt=Number(req.headers["x-wallet-read-expires"]??req.query.expiresAt);
 for(const walletAddress of wallets){for(const scope of ["portfolio","orders"] as const){try{verifyWalletReadProof({walletAddress,scope,nonce,expiresAt,signature:sig});return true;}catch{}}}
 res.status(401).json({error:"Signed wallet ownership is required to read account data.",code:"WALLET_READ_PROOF_REQUIRED"});return false;
}
