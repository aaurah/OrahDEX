import { Router } from "express";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { issueWalletReadChallenge, type WalletReadScope } from "../lib/walletReadAccess.js";

const router = Router();
const ALLOWED_SCOPES = new Set<WalletReadScope>([
  "orders",
  "deposit-history",
  "deposit-pending",
  "stripe-orders",
  "stripe-order-status",
  "portfolio",
]);

router.get("/account/read-challenge", (req, res) => {
  const walletAddress = typeof req.query.walletAddress === "string"
    ? req.query.walletAddress.trim()
    : "";
  const scope = typeof req.query.scope === "string" ? req.query.scope : "";
  const supportedWallet = /^0x[0-9a-fA-F]{40}$/.test(walletAddress) ||
    BSV_NET.addressRegex.test(walletAddress) ||
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(walletAddress);

  if (!supportedWallet || !ALLOWED_SCOPES.has(scope as WalletReadScope)) {
    res.status(400).json({ error: "A supported walletAddress and account-read scope are required." });
    return;
  }

  res.setHeader("Cache-Control", "no-store");
  try {
    res.json(issueWalletReadChallenge(walletAddress, scope as WalletReadScope));
  } catch {
    res.status(503).json({ error: "Wallet read challenge is unavailable. Try again later." });
  }
});

export default router;
