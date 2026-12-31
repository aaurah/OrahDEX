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
import { createPublicClient, http, parseAbi, formatEther, type Address, type Hex } from "viem";
import {
  HTLC_RECOVERY_CHAINS,
  verifyHtlcLockReceipt,
  bindHtlcLockState,
  htlcRefundCalldata,
} from "../lib/htlcRecovery.mjs";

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

  // B-02/H1: strict decimal chain id, explicitly required. Unsupported,
  // malformed, partial or MISSING ids are rejected, never silently
  // mapped onto Ethereum RPCs (no chain default anywhere in recovery).
  const SUPPORTED_CHAINS = Object.keys(HTLC_RECOVERY_CHAINS).map(Number);
  if (typeof chainIdStr !== "string" || !/^[0-9]+$/.test(chainIdStr)) {
    res.status(400).json({ error: "chainId is required and must be a decimal integer." });
    return;
  }
  const chainId = Number(chainIdStr);
  if (!SUPPORTED_CHAINS.includes(chainId)) {
    res.status(400).json({ error: `Unsupported chainId ${chainId}. Supported: ${SUPPORTED_CHAINS.join(", ")}.` });
    return;
  }
  const chainMeta = HTLC_RECOVERY_CHAINS[chainId];

  // Multiple fallback RPCs tried in order until one works. RPC URLs may
  // carry API keys: they are never logged or reflected in responses.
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

  // H1: the approved contract is checked before any RPC result is
  // trusted; with none configured verification fails closed.
  const approvedContract = CONTRACT_ADDRS[chainId];
  if (!approvedContract || !/^0x[0-9a-fA-F]{40}$/.test(approvedContract)) {
    res.status(503).json({ error: `No approved HTLC contract configured for chain ${chainId}; lock state cannot be verified. Preserve the lock ID and transaction hash for recovery review.` });
    return;
  }

  try {
    // Try each RPC in sequence until we get the transaction — track which
    // one worked. Error text from RPC providers is never reflected.
    let tx: Awaited<ReturnType<ReturnType<typeof createPublicClient>["getTransaction"]>> | null = null;
    let workingRpc = rpcList[0];
    for (const rpcUrl of rpcList) {
      try {
        const c = createPublicClient({ transport: http(rpcUrl, { timeout: 8_000 }) });
        // B-02: the RPC must prove it serves the requested chain.
        const rpcChainId = await c.getChainId();
        if (rpcChainId !== chainId) {
          logger.warn({ rpcChainId, chainId }, "bridge: evm-lock-info RPC chain mismatch, trying next");
          continue;
        }
        tx = await c.getTransaction({ hash: txHash as Hex });
        if (tx) { workingRpc = rpcUrl; break; }
      } catch {
        logger.warn({ chainId }, "bridge: evm-lock-info RPC miss, trying next");
      }
    }
    if (!tx) {
      res.status(404).json({
        error: `Transaction not found on chain ${chainId}. It may be very recent (wait 1–2 min) or the hash may be incorrect.`,
      });
      return;
    }

    const contractAddress = tx.to as Address | null;
    if (!contractAddress
        || contractAddress.toLowerCase() !== approvedContract.toLowerCase()) {
      res.status(400).json({ error: "Transaction recipient is not the approved HTLC contract for this chain." });
      return;
    }

    const client = createPublicClient({ transport: http(workingRpc, { timeout: 8_000 }) });

    // H1: receipt success + canonical block + >=3 confirmations +
    // lock selector/calldata + Locked-event binding, all fail-closed,
    // before getLock state is read or refund calldata is offered.
    let receipt = null;
    try {
      receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
    } catch {
      receipt = null;
    }
    if (!receipt) {
      res.status(409).json({ error: "Transaction receipt is not available yet (pending or reorged). Wait for confirmations and look up again. No refund calldata was issued." });
      return;
    }
    let canonicalBlockHash: string | null = null;
    let headBlockNumber: bigint | null = null;
    try {
      const [canonicalBlock, head] = await Promise.all([
        client.getBlock({ blockNumber: receipt.blockNumber }),
        client.getBlockNumber(),
      ]);
      canonicalBlockHash = canonicalBlock?.hash ?? null;
      headBlockNumber = head;
    } catch {
      canonicalBlockHash = null;
      headBlockNumber = null;
    }
    const verified = verifyHtlcLockReceipt({
      tx, receipt, approvedContract, canonicalBlockHash, headBlockNumber,
    });
    if (!verified.ok) {
      const retryable = verified.reason === "insufficient_confirmations"
        || verified.reason === "receipt_not_canonical"
        || verified.reason === "head_block_unknown"
        || verified.reason === "tx_not_mined";
      logger.warn({ chainId, reason: verified.reason }, "bridge: evm-lock-info evidence rejected");
      res.status(retryable ? 409 : 400).json({
        error: retryable
          ? "Lock transaction is not yet canonical with enough confirmations. Wait and look up again. No refund calldata was issued."
          : "This transaction is not a verified HTLC lock on the approved contract. No refund calldata was issued.",
        reason: verified.reason,
        ...(verified.confirmations !== undefined
          ? { confirmations: verified.confirmations } : {}),
      });
      return;
    }

    const { parsed } = verified;
    const lockId = parsed.lockId as Hex;
    const lockedWei = verified.amount;
    const isNative = parsed.kind === "native";

    // getLock state must bind sender/recipient/token/amount/secretHash/
    // timelock to the verified calldata; mismatch or read failure keeps
    // state unknown (tri-state) and offers no calldata.
    let bound: ReturnType<typeof bindHtlcLockState> | null = null;
    try {
      const lockData = await client.readContract({
        address:      contractAddress,
        abi:          HTLC_ABI,
        functionName: "getLock",
        args:         [lockId],
      }) as readonly [Address, Address, Address, bigint, Hex, bigint, boolean, boolean];
      bound = bindHtlcLockState({
        verified, lock: [...lockData], nowSecs: Math.floor(Date.now() / 1000),
      });
      if (!bound.ok) {
        logger.warn({ chainId, reason: bound.reason }, "bridge: evm-lock-info lock binding rejected");
        bound = null;
      }
    } catch {
      bound = null;
    }

    const boundOk = bound?.ok ? bound : null;
    const lockStateVerified = boundOk !== null;
    const timelockUnixSecs = boundOk ? boundOk.timelockUnix : null;
    const isExpired: boolean | null = boundOk ? boundOk.isExpired : null;
    const revealed: boolean | null = boundOk ? boundOk.revealed : null;
    const refunded: boolean | null = boundOk ? boundOk.refunded : null;
    const lockSender = boundOk ? boundOk.sender : null;
    const lockRecipient = boundOk ? boundOk.recipient : null;

    // Refund simulation: refund(bytes32) only (the HTLC contract has no
    // cancel()), only for a verified, expired, unsettled lock, simulated
    // from the bound sender. Simulation failure withholds calldata.
    let refundCalldata: Hex | null = null;
    let canRefund = boundOk !== null && boundOk.canRefund === true;
    if (canRefund && boundOk) {
      const calldata = htlcRefundCalldata(lockId) as Hex | null;
      try {
        if (!calldata) throw new Error("refund calldata unavailable");
        const gasEst = await client.estimateGas({
          to: contractAddress, data: calldata, account: boundOk.sender as Address,
        });
        if (gasEst > 0n) refundCalldata = calldata;
        else canRefund = false;
      } catch {
        canRefund = false;
        refundCalldata = null;
      }
    }

    res.json({
      lockId,
      contractAddress,
      sender: tx.from, lockSender, lockRecipient,
      tokenAddress: isNative ? null : parsed.token,
      isNative,
      amount: lockedWei.toString(),
      amountEth: isNative ? formatEther(lockedWei) : null,
      amountNative: isNative ? formatEther(lockedWei) : null,
      nativeSymbol: chainMeta.nativeSymbol,
      explorerBase: chainMeta.explorerBase,
      txExplorerUrl: `${chainMeta.explorerBase}/tx/${txHash}`,
      confirmations: verified.confirmations,
      timelockUnix: timelockUnixSecs,
      isExpired,
      revealed,
      refunded,
      lockStateVerified,
      canRefund,
      refundCalldata: canRefund ? refundCalldata : null,
      chainId,
      ...(lockStateVerified ? {} : {
        note: "Unable to verify lock state on-chain. Do not assume it settled or expired; preserve the lock ID and transaction hash for recovery review.",
      }),
      ...(boundOk && boundOk.canRefund && !canRefund ? {
        note: "Lock is expired but the refund simulation failed. No refund calldata was issued; preserve the lock ID and transaction hash for recovery review.",
      } : {}),
    });
  } catch (err: any) {
    logger.error({ err: err?.message, txHash }, "bridge: evm-lock-info failed");
    res.status(500).json({ error: "Failed to fetch lock info." });
  }
});

export default router;
