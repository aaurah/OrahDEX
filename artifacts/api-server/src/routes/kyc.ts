import { Router } from "express";

/*
 * OrahDEX is a decentralised, non-custodial, wallet-to-wallet exchange.
 * It does not collect KYC / identity PII (re-audit 26, R26-1: the former
 * submit/status endpoints accepted unauthenticated PII for any wallet and
 * stored it as "approved"). Every KYC path is hard-disabled in code with
 * no environment re-enable, no database access and no-store caching, for
 * every method and sub-path. Wallet signature is the only identity.
 * External fiat providers run their own checks on their own surfaces.
 */
const router = Router();

router.all(["/kyc", "/kyc/*splat"], (_req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache");
  res.status(410).json({
    error: "KYC is not collected by OrahDEX. Connect your wallet to trade.",
    code: "KYC_DISABLED",
  });
});

export default router;
