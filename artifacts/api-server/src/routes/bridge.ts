/**
 * /api/bridge — BSV HTLC bridge endpoints
 *
 * POST /api/bridge/htlc/create   — generate a new HTLC lock record
 * GET  /api/bridge/htlc/:id      — poll status + on-chain detection
 * POST /api/bridge/htlc/:id/cancel — cancel a pending lock
 */

import { Router } from "express";
import { db } from "@workspace/db";
import { htlcLocksTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import { BSV_NET } from "../lib/bsvNetworkConfig.js";
import { createPublicClient, http, parseAbi, encodeFunctionData, type Address, type Hex } from "viem";

const router = Router();
const CCTP_CHAINS: Record<number, { name: string; domain: number }> = {
  1:     { name: "Ethereum", domain: 0 },
  10:    { name: "Optimism", domain: 2 },
  42161: { name: "Arbitrum", domain: 3 },
  8453:  { name: "Base", domain: 6 },
  137:   { name: "Polygon", domain: 7 },
};

// ── POST /api/bridge/htlc/create ─────────────────────────────────────────────
router.post("/htlc/create", (_req, res) => {
  res.status(503).json({
    error: "BSV bridge locks are disabled until recipient-bound claims, sender-bound refunds, and the full on-chain funding path are verified. No lock was created.",
  });
});

// ── GET /api/bridge/htlc/:id — poll status ───────────────────────────────────
router.get("/htlc/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const rows = await db.select().from(htlcLocksTable).where(eq(htlcLocksTable.id, id));

    if (!rows.length) {
      res.status(404).json({ error: "Lock not found." });
      return;
    }

    const lock = rows[0];
    const lockIsTestnet = lock.htlcAddress.startsWith("2");
    if (lockIsTestnet !== BSV_NET.isTestnet) {
      res.status(409).json({ error: "This lock belongs to a different BSV network than the server is configured for." });
      return;
    }
    // This route is intentionally a database-only read. Legacy funding
    // observations are not sufficient evidence for a credit or a spend, so
    // status, balances, and transaction state must never change here. Return
    // an allowlist so spend material and future sensitive columns stay private.

    res.json({
      id: lock.id,
      htlcAddress: lock.htlcAddress,
      amountBsv: lock.amountBsv,
      locktimeBlocks: lock.locktimeBlocks,
      status: lock.status,
      fundingTxid: lock.fundingTxid,
      mintTxHash: lock.mintTxHash,
      createdAtBlock: lock.createdAtBlock,
      createdAt: lock.createdAt,
      updatedAt: lock.updatedAt,
      explorerBase: BSV_NET.explorer,
      settlementPaused: true,
      recoveryNotice: "This legacy lock status is historical only. No automatic funding credit, claim, or refund is active. Preserve the lock ID and transaction details for recovery review.",
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "Failed to get HTLC lock");
    res.status(500).json({ error: "Failed to fetch lock status." });
  }
});

// ── POST /api/bridge/htlc/:id/cancel ─────────────────────────────────────────
router.post("/htlc/:id/cancel", async (req, res) => {
  try {
    const { id } = req.params;
    const rows = await db.select().from(htlcLocksTable).where(eq(htlcLocksTable.id, id));

    if (!rows.length) {
      res.status(404).json({ error: "Lock not found." });
      return;
    }
    const lock = rows[0];

    if (lock.status !== "pending") {
      res.status(400).json({ error: `Cannot cancel a lock with status '${lock.status}'.` });
      return;
    }

    res.status(409).json({
      error: "Closing a bridge request does not cancel its on-chain HTLC or refund funds. The lock status was not changed.",
    });
  } catch (err: any) {
    logger.error({ err: err?.message }, "Failed to cancel HTLC lock");
    res.status(500).json({ error: "Failed to cancel lock." });
  }
});

// ── CCTP: list supported chains ───────────────────────────────────────────────
router.get("/cctp/networks", (_req, res) => {
  res.json({
    protocol: "CCTP",
    available: false,
    message: "CCTP settlement is not connected to Circle burn, attestation, or mint transactions.",
    asset: "USDC",
    chains: Object.entries(CCTP_CHAINS).map(([chainId, info]) => ({
      chainId: Number(chainId),
      name: info.name,
      domain: info.domain,
    })),
  });
});

// ── CCTP: create transfer intent (wallet-to-wallet, contract-based) ──────────
router.post("/cctp/intent", (_req, res) => {
  res.status(503).json({
    error: "CCTP transfers are disabled until real burn, attestation, and mint transactions are verified. No transfer was submitted.",
  });
});

// ── CCTP: poll transfer intent status ─────────────────────────────────────────
router.get("/cctp/intent/:id", (_req, res) => {
  res.status(503).json({
    error: "CCTP status polling is disabled because prior status updates were simulated, not settled on-chain.",
  });
});

// ── GET /api/bridge/evm-lock-info — decode a lockETH tx + return refund path ──
// Called by the HtlcLockRecovery UI so a user can recover ETH whose HTLC
// timelock expired without the counter-party locking.
router.get("/evm-lock-info", async (req, res) => {
  const { txHash, chainId: chainIdStr } = req.query as { txHash?: string; chainId?: string };

  if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    res.status(400).json({ error: "Provide a valid 0x transaction hash." });
    return;
  }

  // B-02: strict decimal chain id. Unsupported/malformed/partial ids
  // are rejected, never silently mapped onto Ethereum RPCs.
  const SUPPORTED_CHAINS = [1, 11155111, 137, 56, 8453, 42161];
  if (chainIdStr !== undefined
      && (typeof chainIdStr !== "string" || !/^[0-9]+$/.test(chainIdStr))) {
    res.status(400).json({ error: "chainId must be a decimal integer." });
    return;
  }
  const chainId = chainIdStr === undefined ? 1 : Number(chainIdStr);
  if (!SUPPORTED_CHAINS.includes(chainId)) {
    res.status(400).json({ error: `Unsupported chainId ${chainId}. Supported: ${SUPPORTED_CHAINS.join(", ")}.` });
    return;
  }

  // Multiple fallback RPCs tried in order until one works
  const RPC_FALLBACKS: Record<number, string[]> = {
    1: [
      process.env.ETH_RPC_URL ?? "",
      "https://ethereum.publicnode.com",
      "https://eth.llamarpc.com",
      "https://1rpc.io/eth",
    ].filter(Boolean),
    11155111: [
      process.env.SEPOLIA_RPC_URL ?? "",
      "https://ethereum-sepolia.publicnode.com",
      "https://sepolia.gateway.tenderly.co",
      "https://rpc.sepolia.org",
      "https://1rpc.io/sepolia",
    ].filter(Boolean),
    137: [
      process.env.POLYGON_RPC_URL ?? "",
      "https://polygon-bor-rpc.publicnode.com",
      "https://polygon.publicnode.com",
    ].filter(Boolean),
    56: [
      process.env.BSC_RPC_URL ?? "",
      "https://bsc-dataseed.binance.org",
      "https://bsc.publicnode.com",
    ].filter(Boolean),
    8453: [
      process.env.BASE_RPC_URL ?? "",
      "https://mainnet.base.org",
      "https://base.publicnode.com",
      "https://1rpc.io/base",
    ].filter(Boolean),
    42161: [
      process.env.ARB_RPC_URL ?? "",
      "https://arb1.arbitrum.io/rpc",
      "https://arbitrum.publicnode.com",
      "https://1rpc.io/arb",
    ].filter(Boolean),
  };
  const CONTRACT_ADDRS: Record<number, string | null> = {
    1:        process.env.EVM_HTLC_CONTRACT_ETH      ?? null,
    11155111: process.env.EVM_HTLC_CONTRACT_SEPOLIA  ?? null,
    137:      process.env.EVM_HTLC_CONTRACT_POLYGON  ?? null,
    56:       process.env.EVM_HTLC_CONTRACT_BSC      ?? null,
    8453:     process.env.EVM_HTLC_CONTRACT_BASE     ?? null,
    42161:    process.env.EVM_HTLC_CONTRACT_ARB      ?? null,
  };
  const rpcList = RPC_FALLBACKS[chainId];

  const HTLC_ABI = parseAbi([
    "function getLock(bytes32 id) view returns (address sender, address recipient, address token, uint256 amount, bytes32 secretHash, uint256 timelockUnix, bool revealed, bool refunded)",
    "function refund(bytes32 id)",
  ]);

  try {
    // Try each RPC in sequence until we get the transaction — track which one worked
    let tx: Awaited<ReturnType<ReturnType<typeof createPublicClient>["getTransaction"]>> | null = null;
    let workingRpc = rpcList[0];
    let lastRpcError = "";
    for (const rpcUrl of rpcList) {
      try {
        const c = createPublicClient({ transport: http(rpcUrl, { timeout: 8_000 }) });
        // B-02: the RPC must prove it serves the requested chain.
        const rpcChainId = await c.getChainId();
        if (rpcChainId !== chainId) {
          lastRpcError = `RPC chain ${rpcChainId} != requested ${chainId}`;
          logger.warn({ rpcUrl, rpcChainId, chainId }, "bridge: evm-lock-info RPC chain mismatch, trying next");
          continue;
        }
        tx = await c.getTransaction({ hash: txHash as Hex });
        if (tx) { workingRpc = rpcUrl; break; }
      } catch (e: any) {
        lastRpcError = e?.message ?? String(e);
        logger.warn({ rpcUrl, err: lastRpcError.slice(0, 80) }, "bridge: evm-lock-info RPC miss, trying next");
      }
    }
    if (!tx) {
      res.status(404).json({
        error: `Transaction not found on chain ${chainId}. It may be very recent (wait 1–2 min) or the hash may be incorrect. (${lastRpcError.slice(0, 120)})`,
      });
      return;
    }

    const input = tx.input ?? "";
    if (!input || input.length < 10) {
      res.status(400).json({ error: "Transaction does not appear to be a contract call." });
      return;
    }

    // lockId is the first 32-byte ABI parameter (bytes 4–35 of calldata)
    // Works for both 1-param (lockETH(bytes32)) and 4-param (lockETH(bytes32,...)) variants
    const lockIdHex = input.slice(10, 74);
    if (lockIdHex.length < 64) {
      res.status(400).json({ error: "Could not extract lockId from calldata." });
      return;
    }
    const lockId = ("0x" + lockIdHex) as Hex;

    // The contract is always the tx recipient -- and it must be the
    // APPROVED HTLC contract configured for this chain. An arbitrary
    // contract that answers getLock/cancel is never trusted, and with
    // no approved contract configured verification fails closed.
    const contractAddress = tx.to as Address | null;
    if (!contractAddress) {
      res.status(400).json({ error: "Could not determine HTLC contract address." });
      return;
    }
    const approvedContract = CONTRACT_ADDRS[chainId];
    if (!approvedContract || !/^0x[0-9a-fA-F]{40}$/.test(approvedContract)) {
      res.status(503).json({ error: `No approved HTLC contract configured for chain ${chainId}; lock state cannot be verified. Preserve the lock ID and transaction hash for recovery review.` });
      return;
    }
    if (contractAddress.toLowerCase() !== approvedContract.toLowerCase()) {
      res.status(400).json({ error: "Transaction recipient is not the approved HTLC contract for this chain." });
      return;
    }

    // Reuse the RPC that successfully returned the transaction
    const client = createPublicClient({ transport: http(workingRpc, { timeout: 8_000 }) });

    // Amount locked = tx.value for native-ETH locks; may be 0 for token locks
    // or contracts where the amount is stored in calldata. getLock() below
    // will correct this via lockData[3] if available.
    let lockedWei = tx.value ?? 0n;

    // Known cancel/refund selectors — try in order of likelihood
    // cancel(bytes32) = 0xc4d252f5, refund(bytes32) = 0x7249fbb6
    const CANCEL_SIGS = [
      { name: "cancel", selector: "0xc4d252f5", abi: "function cancel(bytes32 id)" },
      { name: "refund", selector: "0x7249fbb6", abi: "function refund(bytes32 id)" },
    ] as const;

    // Determine which cancel function the contract exposes by simulation
    let cancelCalldata: Hex | null = null;
    let cancelSimFailed = false;
    let cancelRevertReason = "";

    for (const sig of CANCEL_SIGS) {
      const calldata = (sig.selector + lockId.slice(2).padStart(64, "0")) as Hex;
      try {
        const gasEst = await client.estimateGas({
          to:   contractAddress,
          data: calldata,
          account: tx.from as Address,
        });
        if (gasEst > 0n) {
          cancelCalldata  = calldata;
          break;
        }
      } catch (e: any) {
        cancelRevertReason = e?.message ?? String(e);
        cancelSimFailed = true;
      }
    }

    // Try getLock for richer state info (standard 4-param HTLC ABI)
    // B-01 tri-state: null = unknown/unverified, never manufactured.
    let timelockUnixSecs: number | null = null;
    let revealed: boolean | null  = null;
    let refunded: boolean | null  = null;
    let lockStateVerified = false;
    let lockSender: string | null = null;
    let lockRecipient: string | null = null;
    try {
      const lockData = await client.readContract({
        address:      contractAddress,
        abi:          HTLC_ABI,
        functionName: "getLock",
        args:         [lockId],
      }) as readonly [Address, Address, Address, bigint, Hex, bigint, boolean, boolean];
      // Sender/lock binding (PR #211 residual): getLock state is only
      // authoritative for THIS transaction when the stored lock sender
      // is the transaction sender. A zero sender (no such lock), a
      // different sender (unrelated lock ID), or a zero amount with a
      // native-value tx means the lockId extracted from calldata does
      // not bind to this tx -- state stays unknown, no calldata.
      const ZERO = "0x0000000000000000000000000000000000000000";
      const senderBinds = typeof lockData[0] === "string"
        && lockData[0].toLowerCase() !== ZERO
        && lockData[0].toLowerCase() === String(tx.from).toLowerCase();
      const amountBinds = !(lockedWei > 0n && lockData[3] !== lockedWei);
      if (!senderBinds || !amountBinds) {
        throw new Error("getLock sender/amount does not bind to transaction");
      }
      lockSender    = lockData[0];
      lockRecipient = lockData[1];
      timelockUnixSecs = Number(lockData[5]);
      revealed         = lockData[6];
      refunded         = lockData[7];
      lockStateVerified = true;
      // If tx.value was 0 (token lock or calldata-amount variant), use the
      // on-chain stored amount from getLock so the UI shows the real figure.
      if (lockedWei === 0n && lockData[3] > 0n) {
        lockedWei = lockData[3];
      }
    } catch {
      // Contract doesn't implement getLock — use simulation result
    }

    const amountEth = (Number(lockedWei) / 1e18).toFixed(6);
    const now        = Math.floor(Date.now() / 1000);
    const isExpired: boolean | null =
      timelockUnixSecs !== null && timelockUnixSecs > 0 ? timelockUnixSecs < now : null;
    // Refund calldata only on authoritative state: verified getLock,
    // timelock EXPIRED, not revealed/refunded, and a cancel/refund
    // simulation that passed. Unknown/unexpired never offers calldata.
    const canRefund  = lockStateVerified && isExpired === true
      && !!cancelCalldata && revealed === false && refunded === false;

    if (!lockStateVerified && cancelSimFailed) {
      // Simulation failed — lock may be gone already (already cancelled/revealed)
      // Check tx logs to confirm the lock was ever created
      const receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
      const hasLog  = (receipt?.logs ?? []).some(
        l => l.address?.toLowerCase() === contractAddress.toLowerCase()
      );
      if (!hasLog) {
        res.status(400).json({ error: "This transaction does not appear to interact with the HTLC contract." });
        return;
      }
      // B-01: a log + failed simulation proves neither revealed nor
      // expired nor refunded. Report unknown, offer no calldata.
      res.json({
        lockId, contractAddress, sender: tx.from, lockSender, lockRecipient,
        amount: lockedWei.toString(), amountEth,
        timelockUnix: timelockUnixSecs,
        isExpired, revealed, refunded,
        lockStateVerified,
        canRefund: false,
        refundCalldata: null,
        chainId,
        note: "Unable to verify lock state on-chain. Do not assume it settled or expired; preserve the lock ID and transaction hash for recovery review.",
      });
      return;
    }

    res.json({
      lockId,
      contractAddress,
      sender:       tx.from, lockSender, lockRecipient,
      amount:       lockedWei.toString(),
      amountEth,
      timelockUnix: timelockUnixSecs,
      isExpired,
      revealed,
      refunded,
      lockStateVerified,
      canRefund,
      refundCalldata: canRefund ? cancelCalldata : null,
      chainId,
    });
  } catch (err: any) {
    logger.error({ err: err?.message, txHash }, "bridge: evm-lock-info failed");
    res.status(500).json({ error: "Failed to fetch lock info." });
  }
});

export default router;
