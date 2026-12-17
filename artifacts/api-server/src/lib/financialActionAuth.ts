import type { Request, Response } from "express";
import { verifyFinancialActionProof } from "./walletRequestAuth.js";

export async function requireFinancialActionProof(
  req: Request,
  res: Response,
  walletAddress: string,
  context: Record<string, string>,
): Promise<boolean> {
  try {
    await verifyFinancialActionProof({
      walletAddress,
      context,
      challengeId: req.header("x-wallet-auth-challenge"),
      signature: req.header("x-wallet-auth-signature"),
    });
    return true;
  } catch (err: any) {
    res.status(401).json({ error: err?.message ?? "Wallet authorization is required for this financial action." });
    return false;
  }
}
