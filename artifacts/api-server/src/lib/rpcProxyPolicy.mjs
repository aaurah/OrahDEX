/**
 * Read-only allowlist for the public JSON-RPC proxy (re-audit 17, R17-3).
 *
 * The proxy exists so the frontend can read chain state without exposing
 * provider API keys. It must never relay signed transactions, signing,
 * debug/trace/admin methods, or airdrops: broadcast belongs to the user's
 * connected wallet provider. Anything not listed is refused, including
 * inside batches, so a new provider method fails closed by default.
 */

export const MAX_RPC_BATCH = 20;

const EVM_READ_METHODS = new Set([
  "eth_blockNumber",
  "eth_call",
  "eth_chainId",
  "eth_estimateGas",
  "eth_feeHistory",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getBlockByHash",
  "eth_getBlockByNumber",
  "eth_getBlockTransactionCountByHash",
  "eth_getBlockTransactionCountByNumber",
  "eth_getCode",
  "eth_getLogs",
  "eth_getProof",
  "eth_getStorageAt",
  "eth_getTransactionByBlockHashAndIndex",
  "eth_getTransactionByBlockNumberAndIndex",
  "eth_getTransactionByHash",
  "eth_getTransactionCount",
  "eth_getTransactionReceipt",
  "eth_getUncleByBlockHashAndIndex",
  "eth_getUncleByBlockNumberAndIndex",
  "eth_getUncleCountByBlockHash",
  "eth_getUncleCountByBlockNumber",
  "eth_maxPriorityFeePerGas",
  "eth_protocolVersion",
  "eth_syncing",
  "net_listening",
  "net_peerCount",
  "net_version",
  "web3_clientVersion",
  "web3_sha3",
]);

const SOLANA_READ_METHODS = new Set([
  "getAccountInfo",
  "getBalance",
  "getBlock",
  "getBlockCommitment",
  "getBlockHeight",
  "getBlockProduction",
  "getBlockTime",
  "getBlocks",
  "getBlocksWithLimit",
  "getClusterNodes",
  "getEpochInfo",
  "getEpochSchedule",
  "getFeeForMessage",
  "getFirstAvailableBlock",
  "getGenesisHash",
  "getHealth",
  "getHighestSnapshotSlot",
  "getIdentity",
  "getInflationGovernor",
  "getInflationRate",
  "getInflationReward",
  "getLargestAccounts",
  "getLatestBlockhash",
  "getLeaderSchedule",
  "getMaxRetransmitSlot",
  "getMaxShredInsertSlot",
  "getMinimumBalanceForRentExemption",
  "getMultipleAccounts",
  "getRecentPerformanceSamples",
  "getRecentPrioritizationFees",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getSlot",
  "getSlotLeader",
  "getSlotLeaders",
  "getStakeMinimumDelegation",
  "getSupply",
  "getTokenAccountBalance",
  "getTokenAccountsByDelegate",
  "getTokenAccountsByOwner",
  "getTokenLargestAccounts",
  "getTokenSupply",
  "getTransaction",
  "getTransactionCount",
  "getVersion",
  "getVoteAccounts",
  "isBlockhashValid",
  "simulateTransaction",
]);

/**
 * Validate a JSON-RPC request body (single or batch) for the proxy.
 * Returns { allowed: true } or { allowed: false, method } naming the first
 * refused method (or null for a malformed/oversized body).
 */
export function rpcProxyDecision(chain, body) {
  const allowlist = chain === "solana" ? SOLANA_READ_METHODS : EVM_READ_METHODS;
  const requests = Array.isArray(body) ? body : [body];
  if (requests.length === 0 || requests.length > MAX_RPC_BATCH) {
    return { allowed: false, method: null };
  }
  for (const request of requests) {
    const method = request && typeof request === "object" ? request.method : undefined;
    if (typeof method !== "string" || !allowlist.has(method)) {
      return { allowed: false, method: typeof method === "string" ? method : null };
    }
  }
  return { allowed: true, method: null };
}
