/**
 * deposit.ts — legacy deposit reads only (re-audit 18, R18-1).
 *
 * Exchange-account deposits are disabled for the wallet-to-wallet model.
 * The dead credit handlers (bsv-verify, solana-verify, bsv-challenge and
 * the deposit-address provisioning handlers) were DELETED, not left gated
 * behind the 410 below: solana-verify skipped the sender check for 0x
 * wallets, so re-enabling it as-is would have let anyone claim a public
 * Solana deposit signature into an attacker's EVM ledger. Re-adding any
 * deposit crediting requires a new reviewed handler with signer, asset,
 * network and recipient binding.
 *
 * GET /deposit/history    — list verified deposits for a wallet (legacy read)
 * GET /deposit/bsv-pending — pending BSV deposits (legacy read)
 * Everything else under /deposit/* is 410 (503 for mutations while the
 * deposit-crediting flag is off).
 */

import { Router, type Request, type Response } from "express";
import { EVM_CHAINS } from "../lib/evmHtlc.js";
import { pool } from "@workspace/db";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { getBsvChainStatus } from "../lib/bsvChainMonitor.js";
import { spotGateDecision } from "../lib/spotTradingFlags.mjs";
import { verifyWalletReadProof, type WalletReadScope } from "../lib/walletReadAccess.js";

const router = Router();

function requireDepositReadProof(
  req: Request,
  res: Response,
  walletAddress: string,
  scope: Extract<WalletReadScope, "deposit-history" | "deposit-pending">,
): boolean {
  const signature = typeof req.query.sig === "string" ? req.query.sig : "";
  const nonce = typeof req.query.nonce === "string" ? req.query.nonce : "";
  const expiresAt = Number(req.query.expiresAt);
  try {
    if (!signature || !nonce || !Number.isSafeInteger(expiresAt)) throw new Error("missing proof");
    verifyWalletReadProof({ walletAddress, scope, nonce, expiresAt, signature });
    return true;
  } catch {
    res.status(401).json({
      error: "Signed wallet ownership is required to read deposit history.",
      instructions: `Request /account/read-challenge with scope=${scope}, sign it, and retry with sig, nonce, and expiresAt.`,
    });
    return false;
  }
}

// Exchange-account top-ups are disabled for the wallet-to-wallet P2P model.
// Keep legacy records and pending status readable so users can still audit
// transfers made before the deposit UI was removed.
const LEGACY_DEPOSIT_READ_PATHS = new Set([
  "/deposit/history",
  "/deposit/bsv-pending",
]);

router.use((req, res, next) => {
  // This router is mounted at the API root. Do not intercept sibling routers
  // (swap providers, staking, RPC, etc.) that are mounted after it.
  const path = req.path.toLowerCase().replace(/\/+$/, "") || "/";
  if (path !== "/deposit" && !path.startsWith("/deposit/")) {
    next();
    return;
  }
  if (req.method === "GET" && LEGACY_DEPOSIT_READ_PATHS.has(path)) {
    next();
    return;
  }

  // Tranche 3B: deposit-crediting flag (default OFF) is checked first so
  // its state is observable. Turning it on does NOT resurrect these
  // removed endpoints — the 410 below still applies until a separate
  // reviewed change re-enables a verified crediting path.
  if (req.method !== "GET" && req.method !== "HEAD") {
    const spotGate = spotGateDecision("depositCrediting", process.env);
    if (!spotGate.allowed) {
      res.status(503).json({ code: spotGate.code, error: spotGate.error });
      return;
    }
  }

  res.status(410).json({
    code: "EXCHANGE_DEPOSITS_DISABLED",
    error: "Exchange-account deposits are disabled. Trade from your connected wallet instead.",
  });
});

// ── GET /deposit/address ──────────────────────────────────────────────────────
// Provisions (or returns) the user's dedicated OrahDEX deposit address.
// The address is unique per user wallet — funds sent here are credited to the
// sender's internal ledger after verification via POST /deposit/verify.

router.get("/deposit/address", async (req, res) => {
  const walletAddress = (req.query.walletAddress as string | undefined)?.trim();

  if (!walletAddress || !walletAddress.startsWith("0x")) {
    res.status(400).json({ error: "walletAddress is required (must be 0x…)" });
    return;
  }

  res.status(410).json({
    error: "Exchange deposit addresses are removed. Use direct wallet-to-wallet contract settlement (HTLC/CCTP).",
  });
});

// ── POST /deposit/verify ──────────────────────────────────────────────────────
// Verifies an on-chain transaction and credits the user's internal ledger.
//
// Body: { walletAddress, txHash, chainId? }
//
// Verification steps:
//   1. Lookup the user's deposit address
//   2. Fetch the tx from the RPC provider
//   3. Confirm tx.to === depositAddress (case-insensitive)
//   4. Ensure tx is mined (blockNumber != null)
//   5. Guard against double-credit
//   6. Credit the ledger with ETH value from tx

router.post("/deposit/verify", async (req, res) => {
  const { walletAddress, txHash } = req.body ?? {};

  if (!walletAddress || !walletAddress.startsWith("0x")) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  if (!txHash || !txHash.startsWith("0x")) {
    res.status(400).json({ error: "txHash is required (must be 0x…)" });
    return;
  }

  res.status(410).json({
    error: "Exchange deposit verification is removed. Use direct wallet-to-wallet contract settlement (HTLC/CCTP).",
  });
});

// ── POST /deposit/sweep-wallet ───────────────────────────────────────────────
// Credits the on-chain native balance of a custodial hot wallet to the internal
// trading ledger.  Used when the user's own wallet address has received on-chain
// funds that haven't been credited yet (i.e. the "not tradable" on-chain balance).
//
// Body: { walletAddress, chainId? }
// Uses walletAddress as the on-chain address to read, not a separate deposit addr.

router.post("/deposit/sweep-wallet", async (req, res) => {
  const { walletAddress } = req.body ?? {};

  if (!walletAddress || !walletAddress.startsWith("0x")) {
    res.status(400).json({ error: "walletAddress is required (must be 0x…)" });
    return;
  }

  res.status(410).json({
    error: "Ledger sweep is removed for non-custodial mode. Use direct wallet-to-wallet contract settlement.",
  });
});

// ── GET /deposit/history ──────────────────────────────────────────────────────
// List the user's verified deposit history.

router.get("/deposit/history", async (req, res) => {
  const walletAddress = (req.query.walletAddress as string | undefined)?.trim();
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  if (!requireDepositReadProof(req, res, walletAddress, "deposit-history")) return;

  try {
    const { rows } = await pool.query<{
      tx_hash: string; chain_id: number; asset: string;
      amount: string; verified_at: string;
    }>(
      `SELECT tx_hash, chain_id, asset, amount::text, verified_at
       FROM evm_deposits_verified
       WHERE user_wallet = $1
       ORDER BY verified_at DESC
       LIMIT 50`,
      [walletAddress],
    );

    res.json({
      deposits: rows.map(r => ({
        txHash:     r.tx_hash,
        chainId:    r.chain_id,
        asset:      r.asset,
        amount:     parseFloat(r.amount),
        verifiedAt: r.verified_at,
        explorer:   EVM_CHAINS[r.chain_id]?.blockExplorer ?? "https://etherscan.io",
      })),
    });
  } catch (err) {
    req.log.error({ err }, "deposit/history: failed");
    res.status(500).json({ error: "Failed to fetch deposit history" });
  }
});

// ── GET /deposit/bsv-pending?walletAddress={evm_address} ──────────────────────
// Returns pending and recently confirmed BSV deposits tracked by the SPV
// mempool watcher for the user's internal BSV wallet addresses.
router.get("/deposit/bsv-pending", async (req, res) => {
  const walletAddress = (req.query.walletAddress as string | undefined)?.trim();
  if (!walletAddress) {
    res.status(400).json({ error: "walletAddress is required" });
    return;
  }
  if (!requireDepositReadProof(req, res, walletAddress, "deposit-pending")) return;

  try {
    const [chainStatus, { rows }] = await Promise.all([
      getBsvChainStatus(),
      pool.query<{
        txid:         string;
        bsv_address:  string;
        amount_sat:   string;
        status:       string;
        block_height: number | null;
        detected_at:  Date;
        confirmed_at: Date | null;
      }>(
        `SELECT txid, bsv_address, amount_sat::text, status, block_height,
                detected_at, confirmed_at
         FROM bsv_pending_deposits
         WHERE user_wallet = $1
           AND status IN ('mempool', 'confirmed', 'stale')
           AND detected_at > NOW() - INTERVAL '48 hours'
         ORDER BY detected_at DESC
         LIMIT 20`,
        [walletAddress],
      ),
    ]);

    const chainHeight = chainStatus.blockHeight > 0 ? chainStatus.blockHeight : null;

    const items = rows.map(r => ({
      txid:         r.txid,
      bsvAddress:   r.bsv_address,
      amountSat:    Number(r.amount_sat),
      amountBsv:    (Number(r.amount_sat) / 1e8).toFixed(8),
      status:       r.status,
      blockHeight:  r.block_height,
      chainHeight,
      confirmations: (r.block_height && chainHeight)
        ? Math.max(0, chainHeight - r.block_height + 1)
        : null,
      detectedAt:   r.detected_at.toISOString(),
      confirmedAt:  r.confirmed_at?.toISOString() ?? null,
      explorerUrl:  `${BSV_NET.explorer}/tx/${r.txid}`,
    }));

    res.json(items);
  } catch (err) {
    req.log.error({ err }, "deposit/bsv-pending: failed");
    res.status(500).json({ error: "Failed to fetch pending BSV deposits" });
  }
});

export default router;
