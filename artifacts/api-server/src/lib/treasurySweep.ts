/**
 * BNB treasury sweeps are limited to unswept BNB-denominated platform fee rows.
 * Every payout is claimed before broadcast and durably records its signed
 * transaction so uncertain retries can only reconcile or rebroadcast that same
 * hash. Other fee assets and venue affiliate commissions are not converted or
 * swept by this native-BNB path.
 */
import { pool } from "@workspace/db";
import { randomUUID } from "node:crypto";
import { createPublicClient, http, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bsc } from "viem/chains";
import { logger } from "./logger.js";
import { spotKillSwitchActive } from "./spotTradingFlags.mjs";
import { getOrCreateEvmHotWallet } from "./exchangeHotWallet.js";
import { PostgresTreasurySweepStore } from "./treasurySweepRepository.js";
import {
  runTreasurySweep,
  type TreasuryChainClient,
  type TreasuryHotWallet,
} from "./treasurySweepCore.js";

const PAYOUT = (process.env.TREASURY_PAYOUT_ADDRESS ?? "").trim();
const AUTO = process.env.TREASURY_AUTO_SWEEP === "1";
const RPC = process.env.TREASURY_SWEEP_RPC_URL ??
  process.env.BSC_RPC_URL ??
  "https://bsc-dataseed.binance.org";
const GAS_RESERVE_WEI = 5_000_000_000_000_000n;
const REQUIRED_CONFIRMATIONS = 3n;
const PREPARATION_LEASE_MS = 2 * 60 * 1000;
const store = new PostgresTreasurySweepStore();

function validPrivateKey(value: string | undefined): value is string {
  return typeof value === "string" &&
    /^(?:0x)?[0-9a-fA-F]{64}$/.test(value);
}

async function getExistingWalletForDryRun(): Promise<TreasuryHotWallet | null> {
  const configuredKey = process.env.EXCHANGE_HOT_WALLET_KEY;
  const sharedKey = process.env.EXCHANGE_HOT_WALLET_KEY_ALLOW_EVM_SECRET === "1"
    ? process.env.EVM_WALLET_SECRET
    : undefined;
  const privateKey = validPrivateKey(configuredKey)
    ? configuredKey
    : validPrivateKey(sharedKey)
      ? sharedKey
      : undefined;
  if (privateKey) {
    const normalizedKey = privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
    return { address: privateKeyToAccount(normalizedKey as Hex).address };
  }

  const result = await pool.query<{ value: string }>(
    `SELECT value
       FROM platform_settings
      WHERE key = 'exchange_hot_wallet_address'
      LIMIT 1`,
  );
  const address = result.rows[0]?.value;
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  return { address };
}

function createChainClient(_walletAddress: string, privateKey?: string): TreasuryChainClient {
  const publicClient = createPublicClient({
    chain: bsc,
    transport: http(RPC, { timeout: 8_000, retryCount: 0 }),
  });
  const account = privateKey ? privateKeyToAccount(privateKey as Hex) : undefined;
  return {
    getChainId: () => publicClient.getChainId(),
    getBalance: (address) => publicClient.getBalance({ address: address as Address }),
    estimateGas: ({ account: from, to, value }) => publicClient.estimateGas({
      account: from as Address,
      to: to as Address,
      value,
    }),
    getGasPrice: () => publicClient.getGasPrice(),
    getPendingNonce: async (address) => BigInt(await publicClient.getTransactionCount({
        address: address as Address,
        blockTag: "pending",
      })),
    signTransaction: async ({ chainId, nonce, gas, gasPrice, to, value }) => {
      if (!account) throw new Error("Treasury hot-wallet signing key is unavailable.");
      if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("Treasury hot-wallet nonce exceeds supported safe precision.");
      }
      return account.signTransaction({
        chainId,
        nonce: Number(nonce),
        gas,
        gasPrice,
        to: to as Address,
        value,
        type: "legacy",
      });
    },
    hashTransaction: (rawTransaction) => keccak256(rawTransaction as Hex),
    sendRawTransaction: (rawTransaction) =>
      publicClient.sendRawTransaction({ serializedTransaction: rawTransaction as Hex }),
    getTransactionReceipt: async (hash) => {
      const receipt = await publicClient.getTransactionReceipt({ hash: hash as Hex });
      return { status: receipt.status, blockNumber: receipt.blockNumber };
    },
    getTransaction: async (hash) => {
      const transaction = await publicClient.getTransaction({ hash: hash as Hex });
      return transaction ? { hash: transaction.hash } : null;
    },
    getBlockNumber: () => publicClient.getBlockNumber(),
  };
}

export async function sweepTreasury(dryRun: boolean) {
  // R08: treasury execution obeys the global kill switch. Dry-run /
  // reconciliation reads stay available during a halt; no new payout
  // may be prepared or broadcast while killed (ambiguous = killed).
  if (!dryRun && spotKillSwitchActive(process.env)) {
    throw Object.assign(
      new Error("Treasury sweep execution is halted by the trading kill switch."),
      { code: "SPOT_KILL_SWITCH_ACTIVE" },
    );
  }
  return runTreasurySweep(dryRun, {
    store,
    payoutAddress: PAYOUT,
    gasReserveWei: GAS_RESERVE_WEI,
    requiredConfirmations: REQUIRED_CONFIRMATIONS,
    leaseDurationMs: PREPARATION_LEASE_MS,
    now: () => Date.now(),
    createAttemptId: () => randomUUID(),
    getExistingWallet: getExistingWalletForDryRun,
    getOrCreateWallet: async () => {
      const hot = await getOrCreateEvmHotWallet();
      return { address: hot.address, privateKey: hot.privKeyHex };
    },
    createChainClient,
  });
}

// Automatic execution remains opt-in through TREASURY_AUTO_SWEEP=1. The default
// interval is read-only and uses an existing wallet without creating one.
setInterval(() => {
  sweepTreasury(!AUTO || spotKillSwitchActive(process.env))
    .then((result) => {
      if (result.configured && result.action !== "skipped") {
        logger.info({
          action: result.action,
          feeLiabilityBnb: "feeLiabilityBnb" in result ? result.feeLiabilityBnb : undefined,
          proposedAmountBnb: "proposedAmountBnb" in result ? result.proposedAmountBnb : undefined,
          attemptId: "attemptId" in result ? result.attemptId : undefined,
          txHash: "txHash" in result ? result.txHash : undefined,
          dryRun: result.dryRun,
        }, "treasury: sweep check");
      }
    })
    .catch((error: unknown) => {
      logger.warn({
        errorName: error instanceof Error ? error.name : "unknown",
      }, "treasury: scheduled sweep check failed");
    });
}, 6 * 60 * 60 * 1000).unref?.();
