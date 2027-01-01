/**
 * liquidity.ts — LP add/remove with proper ledger accounting.
 *
 * Rules (from the ledger design doc):
 *  - LP value is NOT added back to user_balances (no double-counting)
 *  - LP is tracked in liquidity_positions only
 *  - /portfolio shows LP under defi.lpPositions as a separate field
 *
 * Auth model:
 *  EVM wallets (0x…) MUST sign a single-use challenge bound to the exact
 *  amounts for adds, and to the exact position for removals. Non-EVM wallets
 *  continue through the legacy per-wallet ledger guard.
 */

import { Router, type IRouter } from "express";
import {
  addLiquidity,
  removeLiquidity,
  getLpPositions,
  normalizeLedgerAddress,
  normalizeLiquidityAmount,
} from "../lib/ledger.js";
import {
  issueLiquidityChallenge,
  verifyLiquiditySignature,
} from "../lib/walletAuth.js";
import { pool } from "@workspace/db";
import { rejectLegacyRefundIfUnevidenced, rejectUnverifiedMoneyPath } from "../lib/unverifiedMoneyPaths.mjs";
import { requireWalletReadProof } from "../lib/walletReadAccess.js";

const router: IRouter = Router();

// Whitelist of asset symbols the ledger may book. Mirrors the spot universe
// + the on-chain bridges we actually settle. Add new tokens here, not via
// arbitrary user input.
const ASSET_WHITELIST = new Set<string>([
  "BTC","ETH","BSV","USDT","USDC","DAI","WBTC","WETH",
  "BNB","SOL","XRP","ADA","DOGE","DOT","LINK","TRX","BTT","WIN","JST","ORAH",
]);

const MAX_AMOUNT = 1e12;   // sanity cap; well above any realistic LP deposit
const MAX_PCT    = 100;

function isEvmAddress(s: unknown): s is string {
  return typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
}

function asAsset(v: unknown, label: string): string {
  if (typeof v !== "string" || !v) throw new Error(`${label} is required`);
  const sym = v.toUpperCase();
  if (!ASSET_WHITELIST.has(sym))   throw new Error(`${label} '${sym}' is not a supported asset`);
  return sym;
}

// ── POST /liquidity/challenge ──────────────────────────────────────────────────
// Add body includes amountA + amountB; remove body includes positionId.
router.post("/liquidity/challenge", (req, res) => {
  // Re-audit 15 A1: adds are hard-disabled (no nonce minted); the remove
  // challenge stays reachable for the preserved, reconciled exit.
  if ((req.body ?? {}).action === "add") {
    if (rejectUnverifiedMoneyPath(res, "liquidity-add")) return;
  }
  const { walletAddress, action, poolId } = (req.body ?? {}) as {
    walletAddress?: string; action?: string; poolId?: string;
    amountA?: unknown; amountB?: unknown; positionId?: unknown;
  };
  if (!isEvmAddress(walletAddress)) {
    res.status(400).json({ error: "walletAddress must be an EVM (0x…) address" });
    return;
  }
  if (action !== "add" && action !== "remove") {
    res.status(400).json({ error: "action must be 'add' or 'remove'" });
    return;
  }
  if (typeof poolId !== "string" || !poolId) {
    res.status(400).json({ error: "poolId is required" });
    return;
  }
  let amountA: string | undefined;
  let amountB: string | undefined;
  let assetA: string | undefined;
  let assetB: string | undefined;
  let positionId: number | undefined;
  try {
    if (action === "add") {
      amountA = normalizeLiquidityAmount(req.body?.amountA, "amountA");
      amountB = normalizeLiquidityAmount(req.body?.amountB, "amountB");
      assetA = asAsset(req.body?.assetA, "assetA");
      assetB = asAsset(req.body?.assetB, "assetB");
      if (assetA === assetB) throw new Error("assetA and assetB must differ");
      if ([assetA, assetB].sort().join("-") !== poolId) {
        throw new Error("poolId does not match assetA/assetB");
      }
    } else {
      positionId = Number(req.body?.positionId);
      if (!Number.isSafeInteger(positionId) || positionId <= 0) {
        throw new Error("positionId must be a positive integer");
      }
    }
  } catch (err: any) {
    res.status(400).json({ error: err.message });
    return;
  }
  const challenge = issueLiquidityChallenge({ walletAddress, action, poolId, amountA, amountB, assetA, assetB, positionId });
  res.json(challenge);
});

// ── GET /liquidity ─────────────────────────────────────────────────────────────
router.get("/liquidity", async (req, res) => {
  const walletAddress = req.query.walletAddress as string;
  if (!requireWalletReadProof(req, res, String(walletAddress ?? ""), "portfolio")) return;
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  try {
    const positions = await getLpPositions(walletAddress);
    res.json({ walletAddress, positions });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch LP positions");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── POST /liquidity ────────────────────────────────────────────────────────────
// Body: { walletAddress, assetA, assetB, amountA, amountB, nonce?, signature? }
// EVM wallets MUST include nonce + signature (from /liquidity/challenge).
router.post("/liquidity", async (req, res) => {
  // Re-audit 15 A1 hard disable: refuse before signature verification
  // consumes the single-use nonce or any ledger write.
  if (rejectUnverifiedMoneyPath(res, "liquidity-add")) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const walletAddress = body.walletAddress;

  if (typeof walletAddress !== "string" || !walletAddress || walletAddress.trim() !== walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }

  let assetA: string, assetB: string, amountA: string, amountB: string;
  try {
    assetA  = asAsset(body.assetA, "assetA");
    assetB  = asAsset(body.assetB, "assetB");
    amountA = normalizeLiquidityAmount(body.amountA, "amountA");
    amountB = normalizeLiquidityAmount(body.amountB, "amountB");
  } catch (err: any) {
    res.status(400).json({ error: "Invalid input" });
    return;
  }
  if (assetA === assetB) {
    res.status(400).json({ error: "assetA and assetB must differ" });
    return;
  }

  const poolId = [assetA, assetB].sort().join("-");

  // Non-EVM identifiers have no signed flow here: reject outright rather
  // than debit an unsigned (possibly reserved/victim) ledger row.
  if (!isEvmAddress(walletAddress)) {
    res.status(400).json({ error: "walletAddress must be an EVM (0x…) address", code: "UNSUPPORTED_WALLET_FORMAT" });
    return;
  }
  {
    // Every EVM wallet must authorize the exact amounts being removed.
    const nonce     = typeof body.nonce     === "string" ? body.nonce     : "";
    const signature = typeof body.signature === "string" ? body.signature : "";
    if (!nonce || !signature) {
      res.status(401).json({ error: "Signed challenge required. Call POST /liquidity/challenge first." });
      return;
    }
    try {
      verifyLiquiditySignature({
        walletAddress, nonce, signature, action: "add", poolId,
        amountA: amountA.toString(), amountB: amountB.toString(), assetA, assetB,
      });
    } catch (err: any) {
      res.status(401).json({ error: "Invalid signature or liquidity intent" });
      return;
    }
  }

  try {
    const result = await addLiquidity({
      walletAddress,
      poolId,
      assetA,
      assetB,
      amountA: amountA.toString(),
      amountB: amountB.toString(),
    });

    req.log.info({ walletAddress, poolId, amountA, amountB, lpTokens: result.lpTokens }, "LP added");
    res.status(201).json({
      positionId: result.positionId,
      poolId,
      assetA,
      assetB,
      amountA,
      amountB,
      lpTokens:  result.lpTokens,
      status:    "active",
    });
  } catch (err: any) {
    if (err?.message?.startsWith("INSUFFICIENT_FUNDS")) {
      const asset = err.message.split(":")[1] ?? "unknown";
      res.status(422).json({ error: "Insufficient balance", asset });
      return;
    }
    req.log.error({ err }, "Failed to add liquidity");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ── DELETE /liquidity/:positionId ──────────────────────────────────────────────
// Preserved exit (re-audit 15 A1): a position exists only if its add debited
// both assets in the same transaction, and removal returns exactly the
// stored amounts atomically — authenticated and reconciled, so it stays
// reachable while adds are hard-disabled and under the kill switch.
// Body: { walletAddress, nonce?, signature? } — same auth rules as POST.
router.delete("/liquidity/:positionId", async (req, res) => {
  if (rejectLegacyRefundIfUnevidenced(res)) return; // F-04
  const body = (req.body ?? {}) as Record<string, unknown>;
  const walletAddress = body.walletAddress;
  const positionId    = parseInt(req.params.positionId, 10);

  if (typeof walletAddress !== "string" || !walletAddress || !Number.isInteger(positionId) || positionId <= 0) {
    res.status(400).json({ error: "walletAddress and a valid positionId are required" });
    return;
  }

  if (!isEvmAddress(walletAddress)) {
    res.status(400).json({ error: "walletAddress must be an EVM (0x…) address", code: "UNSUPPORTED_WALLET_FORMAT" });
    return;
  }
  {
    const nonce     = typeof body.nonce     === "string" ? body.nonce     : "";
    const signature = typeof body.signature === "string" ? body.signature : "";
    if (!nonce || !signature) {
      res.status(401).json({ error: "Signed challenge required. Call POST /liquidity/challenge first." });
      return;
    }
    // Bind both the actual pool and position ID. A challenge for another LP
    // position, even in the same pool, cannot authorize this withdrawal.
    let resolvedPool = "";
    try {
      const { rows } = await pool.query<{ pool_id: string }>(
        "SELECT pool_id FROM liquidity_positions WHERE id = $1 AND wallet_address = $2",
        [positionId, normalizeLedgerAddress(walletAddress)],
      );
      resolvedPool = rows[0]?.pool_id ?? "";
    } catch (err) {
      req.log.error({ err }, "Failed to resolve poolId for liquidity remove");
      res.status(500).json({ error: "Unable to verify liquidity position" });
      return;
    }
    if (!resolvedPool) {
      res.status(404).json({ error: "Position not found or already removed" });
      return;
    }
    try {
      verifyLiquiditySignature({
        walletAddress, nonce, signature, action: "remove",
        poolId: resolvedPool, positionId,
      });
    } catch (err: any) {
      res.status(401).json({ error: "Invalid signature or liquidity intent" });
      return;
    }
  }

  try {
    const result = await removeLiquidity({ walletAddress, positionId });
    req.log.info({ walletAddress, positionId }, "LP removed");
    res.json({
      positionId,
      status:  "removed",
      returned: { [result.assetA]: result.amountA, [result.assetB]: result.amountB },
    });
  } catch (err: any) {
    if (err?.message === "POSITION_NOT_FOUND") {
      res.status(404).json({ error: "Position not found or already removed" });
      return;
    }
    req.log.error({ err }, "Failed to remove liquidity");
    res.status(500).json({ error: "Internal server error" });
  }
});

export { MAX_AMOUNT as LIQUIDITY_MAX_AMOUNT };
export default router;
