/**
 * evmPaymentVerify.ts — fetch + bind a native-currency EVM payment
 * (re-audit 14 F-1/F-2). Fails closed: unknown chain, non-native
 * currency, RPC failure, missing/reverted tx, wrong sender/recipient, or
 * underpayment all refuse. The tx hash must additionally be claimed
 * single-use by the caller (paymentTxClaim.ts) inside its transaction.
 */
import {
  chainIdForChain,
  decimalToWei,
  nativeCurrencyForChain,
  PAYMENT_TX_MAX_AGE_SECONDS,
  requiredConfirmationsForChain,
  verifyEvmPaymentBinding,
} from "./evmPaymentBinding.mjs";

export const EVM_CHAIN_RPC_URLS: Record<string, string> = {
  ETH: process.env["ETH_RPC_URL"] ?? "https://ethereum-rpc.publicnode.com",
  BNB: process.env["BSC_RPC_URL"] ?? "https://bsc-dataseed.binance.org",
  BASE: process.env["BASE_RPC_URL"] ?? "https://mainnet.base.org",
  MATIC: process.env["POLYGON_RPC_URL"] ?? "https://polygon-bor-rpc.publicnode.com",
  POL: process.env["POLYGON_RPC_URL"] ?? "https://polygon-bor-rpc.publicnode.com",
  ARB: process.env["ARBITRUM_RPC_URL"] ?? "https://arb1.arbitrum.io/rpc",
  OP: process.env["OPTIMISM_RPC_URL"] ?? "https://mainnet.optimism.io",
  AVAX: process.env["AVALANCHE_RPC_URL"] ?? "https://api.avax.network/ext/bc/C/rpc",
};

async function rpcCall(rpc: string, method: string, params: unknown[]): Promise<unknown> {
  const resp = await fetch(rpc, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) throw new Error(`RPC HTTP ${resp.status}`);
  const json = (await resp.json()) as { result?: unknown; error?: { message?: string } };
  if (json.error) throw new Error(json.error.message ?? "RPC error");
  return json.result ?? null;
}

export async function verifyNativeEvmPayment(params: {
  chain: string;
  currency: string;
  txHash: string;
  expectedFrom: string;
  expectedTo: string;
  /** Decimal price in native currency units, e.g. "0.05". */
  minAmount: string;
}): Promise<{ ok: boolean; reason?: string }> {
  const chain = params.chain.toUpperCase();
  const native = nativeCurrencyForChain(chain);
  if (!native || !EVM_CHAIN_RPC_URLS[chain]) {
    return {
      ok: false,
      reason: `Payments on chain "${params.chain}" cannot be verified; refusing. Supported EVM chains: ${Object.keys(EVM_CHAIN_RPC_URLS).join(", ")}.`,
    };
  }
  if (params.currency.toUpperCase() !== native) {
    return {
      ok: false,
      reason: `Only native ${native} payments on ${chain} can be verified; ${params.currency} payments are refused.`,
    };
  }
  const minValueWei = decimalToWei(params.minAmount);
  if (minValueWei === null) return { ok: false, reason: "Price is not verifiable." };
  const rpc = EVM_CHAIN_RPC_URLS[chain]!;
  let tx: any, receipt: any, headHex: unknown, rpcChainIdHex: unknown;
  try {
    [tx, receipt, headHex, rpcChainIdHex] = await Promise.all([
      rpcCall(rpc, "eth_getTransactionByHash", [params.txHash]),
      rpcCall(rpc, "eth_getTransactionReceipt", [params.txHash]),
      rpcCall(rpc, "eth_blockNumber", []),
      // B3: prove the RPC endpoint is really the chain being paid on —
      // a misconfigured/spoofed RPC must not vouch for another chain.
      rpcCall(rpc, "eth_chainId", []),
    ]);
  } catch (err: any) {
    return { ok: false, reason: `Could not verify payment on ${chain}: ${err?.message ?? "timeout"}` };
  }
  const headBlock =
    typeof headHex === "string" && /^0x[0-9a-fA-F]+$/.test(headHex)
      ? parseInt(headHex, 16)
      : null;
  const rpcChainId =
    typeof rpcChainIdHex === "string" && /^0x[0-9a-fA-F]+$/.test(rpcChainIdHex)
      ? parseInt(rpcChainIdHex, 16)
      : null;
  // B3 freshness: fetch both block timestamps from the same RPC so the
  // tx age is measured in chain time, not wall-clock time.
  let txBlockTimestamp: number | null = null;
  let headBlockTimestamp: number | null = null;
  try {
    const txBlockHex = typeof receipt?.blockNumber === "string" ? receipt.blockNumber : null;
    const [txBlock, headBlockObj] = await Promise.all([
      txBlockHex ? rpcCall(rpc, "eth_getBlockByNumber", [txBlockHex, false]) : Promise.resolve(null),
      headBlock !== null
        ? rpcCall(rpc, "eth_getBlockByNumber", ["0x" + headBlock.toString(16), false])
        : Promise.resolve(null),
    ]) as any[];
    const ts = (b: any) =>
      typeof b?.timestamp === "string" && /^0x[0-9a-fA-F]+$/.test(b.timestamp)
        ? parseInt(b.timestamp, 16)
        : null;
    txBlockTimestamp = ts(txBlock);
    headBlockTimestamp = ts(headBlockObj);
  } catch {
    txBlockTimestamp = null;
    headBlockTimestamp = null;
  }
  return verifyEvmPaymentBinding({
    tx,
    receipt,
    headBlock,
    expectedFrom: params.expectedFrom,
    expectedTo: params.expectedTo,
    minValueWei,
    minConfirmations: requiredConfirmationsForChain(chain) ?? 6,
    expectedChainId: chainIdForChain(chain),
    rpcChainId,
    txBlockTimestamp,
    headBlockTimestamp,
    maxAgeSeconds: PAYMENT_TX_MAX_AGE_SECONDS,
  });
}
