/**
 * providerEvmVerify.ts — H3 (REAUDIT29): real on-chain verification of
 * provider-reported EVM payout/refund transactions.
 *
 * Provider status strings never close exposure for an EVM leg. This
 * verifier fetches the transaction + receipt from Ethereum mainnet
 * (chainId must be exactly 1) and delegates the decision to the pure
 * evaluator in providerStatusEvidence.mjs: receipt success, hash
 * binding, >= 3 confirmations, and native value / ERC-20 Transfer
 * log(s) from the exact verified token contract delivering at least
 * the floor amount to the exact recipient. Any RPC/identity failure
 * fails closed (exposure retained for operator reconciliation).
 *
 * Batch-1 provider pairs are all Ethereum mainnet; other EVM chains
 * are rejected by the core before this is called.
 */
import { createPublicClient, http } from "viem";
import { mainnet } from "viem/chains";
import {
  decimalToRawCeil,
  evaluateEvmTransferEvidence,
} from "./providerStatusEvidence.mjs";

function getEthRpcUrl(): string {
  if (process.env.ETH_RPC_URL) return process.env.ETH_RPC_URL;
  if (process.env.ALCHEMY_API_KEY) {
    return `https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`;
  }
  return "https://ethereum-rpc.publicnode.com";
}

export interface ProviderEvmVerifyArgs {
  kind: "payout" | "refund";
  txHash: string;
  recipient: string;
  minAmount: number | string;
  identity: {
    chainId: number | null;
    contractAddress: string | null;
    decimals: number;
  } | null;
  forbiddenSenders?: string[];
  notBeforeMs?: number | null;
}

export async function verifyProviderEvmTransfer(
  args: ProviderEvmVerifyArgs,
): Promise<{ ok: boolean; reason: string | null; amountRaw?: string | null; confirmations?: number | null }> {
  const prefix = args.kind;
  try {
    if (!args.identity || args.identity.chainId !== 1) {
      return { ok: false, reason: `${prefix}_onchain_unsupported_chain` };
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(args.txHash ?? ""))) {
      return { ok: false, reason: `${prefix}_onchain_tx_invalid` };
    }
    const minAmountRaw = decimalToRawCeil(args.minAmount, args.identity.decimals);
    if (minAmountRaw == null || minAmountRaw <= 0n) {
      return { ok: false, reason: `${prefix}_onchain_min_amount_invalid` };
    }
    const client = createPublicClient({
      chain: mainnet,
      transport: http(getEthRpcUrl(), { timeout: 8_000, retryCount: 0 }),
    });
    if (await client.getChainId() !== 1) {
      return { ok: false, reason: `${prefix}_onchain_wrong_chain` };
    }
    const hash = args.txHash as `0x${string}`;
    const [tx, receipt, latestBlockNumber] = await Promise.all([
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
      client.getBlockNumber(),
    ]);
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    const result = evaluateEvmTransferEvidence({
      txHash: args.txHash,
      tx: { hash: tx.hash, to: tx.to, value: tx.value, from: tx.from },
      forbiddenSenders: args.forbiddenSenders ?? [],
      notBeforeMs: args.notBeforeMs ?? null,
      blockTimestamp: block.timestamp,
      receipt: {
        transactionHash: receipt.transactionHash,
        status: receipt.status,
        blockNumber: receipt.blockNumber,
        logs: receipt.logs.map((l) => ({
          address: l.address, topics: [...l.topics], data: l.data,
        })),
      },
      latestBlockNumber,
      minConfirmations: 3,
      recipient: args.recipient,
      tokenAddress: args.identity.contractAddress,
      minAmountRaw,
    });
    return result.ok
      ? { ok: true, reason: null, amountRaw: result.amountRaw, confirmations: result.confirmations }
      : { ok: false, reason: result.reason, amountRaw: result.amountRaw, confirmations: result.confirmations };
  } catch {
    // RPC down / tx not found / unconfirmed: fail closed, retain exposure.
    return { ok: false, reason: `${prefix}_onchain_lookup_failed` };
  }
}
