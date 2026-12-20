import { encodeFunctionData, encodeAbiParameters, keccak256, stringToHex, type Hex } from "viem";
import {
  getDeployedOrderbookEscrowConfig, getEvmOrderbookEscrowConfig,
  ORDERBOOK_ESCROW_ABI, publicClient,
} from "./evmOrderbookEscrow.js";
import { planEvmOrderbookFill } from "./orderMatchingAmounts.js";
import { formatUnits } from "./money.js";
import { getTokenInfo, isNativeAsset } from "./tokenRegistry.js";

export function retryFunding(ref: string | null | undefined) {
  const match = /^evm-order:1:(0x[a-f\d]{40}):(0x[a-f\d]{64}):(0x[a-f\d]{64})$/i.exec(ref ?? "");
  if (!match) throw new Error("This order does not have a verified Ethereum orderbook lock.");
  return { address: match[1] as Hex, key: match[2] as Hex };
}

export async function retryConfig() {
  const config = await getDeployedOrderbookEscrowConfig();
  if (!config.available) throw new Error("Ethereum orderbook escrow is unavailable. No funds were moved.");
  return config;
}

export async function retryPreparationContext() {
  if (process.env.EVM_ORDERBOOK_MATCHING_ENABLED !== "true") {
    throw new Error("Ethereum matching is paused. No transaction was prepared.");
  }
  // Settlement is relayer-only on-chain; preparation simulates as the
  // authorised relayer and never prepares a user-submitted settle.
  const config = await getEvmOrderbookEscrowConfig();
  if (!config.available) {
    throw new Error("Ethereum orderbook escrow is unavailable. No funds were moved.");
  }
  return { config, block: await publicClient().getBlock() };
}

export async function readRetryOrder(address: Hex, key: Hex, blockNumber?: bigint) {
  const row = await publicClient().readContract({
    address, abi: ORDERBOOK_ESCROW_ABI, functionName: "orders", args: [key], blockNumber,
  });
  return {
    maker: row[0], base: row[1], quote: row[2], original: row[3],
    remaining: row[4], escrow: row[5], price: row[6],
    expiresAt: row[7], side: row[8], active: row[9],
  };
}

type StoredOrder = {
  id: string; symbol: string; walletAddress: string; side: string;
  fundingRef: string | null; chainId: number | null;
};
export function validateRetryOrder(
  row: StoredOrder, state: Awaited<ReturnType<typeof readRetryOrder>>,
) {
  const tokenAddress = (symbol: string) => {
    if (isNativeAsset(1, symbol)) return "0x0000000000000000000000000000000000000000";
    const token = getTokenInfo(1, symbol);
    if (!token || token.decimals !== 18) throw new Error("Unsupported Ethereum settlement asset.");
    return token.address.toLowerCase();
  };
  const [base, quote] = row.symbol.split("/");
  if (row.chainId !== 1 || !base || !quote ||
      state.maker.toLowerCase() !== row.walletAddress.toLowerCase() ||
      state.side !== (row.side === "buy" ? 0 : row.side === "sell" ? 1 : -1) ||
      state.base.toLowerCase() !== tokenAddress(base) ||
      state.quote.toLowerCase() !== tokenAddress(quote)) {
    throw new Error("The stored order does not match its on-chain owner, side, or assets.");
  }
}

export async function prepareRetry(
  requested: StoredOrder, counter: StoredOrder, walletAddress: string,
  context?: Awaited<ReturnType<typeof retryPreparationContext>>,
) {
  const { config, block } = context ?? await retryPreparationContext();
  const first = retryFunding(requested.fundingRef);
  const second = retryFunding(counter.fundingRef);
  if (first.address.toLowerCase() !== config.address.toLowerCase() ||
      second.address.toLowerCase() !== config.address.toLowerCase() ||
      requested.symbol !== counter.symbol ||
      requested.side === counter.side ||
      requested.walletAddress.toLowerCase() !== walletAddress.toLowerCase() ||
      requested.walletAddress.toLowerCase() === counter.walletAddress.toLowerCase()) {
    throw new Error("These orders cannot be matched for this wallet.");
  }
  const client = publicClient();
  const [a, b] = await Promise.all([
    readRetryOrder(config.address, first.key, block.number),
    readRetryOrder(config.address, second.key, block.number),
  ]);
  validateRetryOrder(requested, a);
  validateRetryOrder(counter, b);
  if (![a, b].every(order => order.active && order.expiresAt > block.timestamp)) {
    throw new Error("An order is no longer active. Refresh My Orders before retrying.");
  }
  const [buy, sell] = requested.side === "buy" ? [a, b] : [b, a];
  const buyKey = requested.side === "buy" ? first.key : second.key;
  const sellKey = requested.side === "sell" ? first.key : second.key;
  const maxBaseAmount = buy.remaining < sell.remaining ? buy.remaining : sell.remaining;
  const fill = planEvmOrderbookFill({
    maxBaseAmount, buyPrice: buy.price, sellPrice: sell.price,
    // The existing resting order is the maker.
    makerPrice: b.price,
  });
  if (!fill || fill.quoteAmount > buy.escrow || fill.baseAmount > sell.escrow) {
    throw new Error("No executable amount satisfies both on-chain price limits and escrow balances.");
  }
  const settlementId = keccak256(encodeAbiParameters([
    { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" },
    { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" },
  ], [
    keccak256(stringToHex("orahdex-wallet-retry-v1")), buyKey, sellKey,
    buy.remaining, sell.remaining, fill.baseAmount, fill.quoteAmount,
  ]));
  const args = [settlementId, buyKey, sellKey, fill.baseAmount, fill.quoteAmount] as const;
  // Read-only simulation as the authorised relayer. The returned plan is
  // informational; only the relayer can submit settle() on-chain.
  await client.simulateContract({
    address: config.address, abi: ORDERBOOK_ESCROW_ABI, functionName: "settle",
    args, account: config.relayerAddress,
  });
  const fee = fill.quoteAmount * BigInt(config.feeBps) / 10_000n;
  return {
    chainId: 1, escrowAddress: config.address, settlementId, buyOrderKey: buyKey, sellOrderKey: sellKey,
    orderId: requested.id, counterOrderId: counter.id, symbol: requested.symbol,
    buyer: buy.maker, seller: sell.maker,
    baseAmount: formatUnits(fill.baseAmount, 18),
    quoteAmount: formatUnits(fill.quoteAmount, 18),
    feeAmount: formatUnits(fee, 18),
    sellerReceives: formatUnits(fill.quoteAmount - fee, 18),
    baseAmountRaw: fill.baseAmount.toString(), quoteAmountRaw: fill.quoteAmount.toString(),
    data: encodeFunctionData({ abi: ORDERBOOK_ESCROW_ABI, functionName: "settle", args }),
    expiresAt: Number((a.expiresAt < b.expiresAt ? a.expiresAt : b.expiresAt)),
  };
}
