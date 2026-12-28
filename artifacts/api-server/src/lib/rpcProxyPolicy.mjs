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
export const MAX_RPC_COST = 50;
export const MAX_RPC_PARAMS_BYTES = 65_536;
export const SUPPORTED_EVM_CHAIN_IDS = new Set([1, 56, 137, 8453, 42161, 10, 43114]);

// Weighted cost: expensive history/proof/simulation methods burn budget
// faster than point reads, so a batch cannot amplify quota use 20x free.
const METHOD_COST = {
  eth_getLogs: 20, eth_getProof: 20, eth_call: 5, eth_estimateGas: 5,
  eth_feeHistory: 10, eth_getBlockByHash: 5, eth_getBlockByNumber: 5,
  simulateTransaction: 20, getBlock: 10, getMultipleAccounts: 5,
  getSignaturesForAddress: 10, getTokenAccountsByOwner: 10,
  getTokenAccountsByDelegate: 10, getProgramAccounts: 20,
};
export function rpcMethodCost(method) { return METHOD_COST[method] ?? 1; }

function paramsBytes(params) {
  try { return JSON.stringify(params ?? null).length; } catch { return Infinity; }
}
function hexBlock(value) {
  if (value === "latest" || value === "pending" || value === "earliest" || value === "safe" || value === "finalized") return null;
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) return BigInt(value);
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return undefined;
}
function validateParams(chain, method, params) {
  if (params !== undefined && !Array.isArray(params) && (typeof params !== "object" || params === null)) return false;
  if (paramsBytes(params) > MAX_RPC_PARAMS_BYTES) return false;
  const arr = Array.isArray(params) ? params : [];
  if (method === "eth_getLogs") {
    const filter = arr[0];
    if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false;
    const from = hexBlock(filter.fromBlock ?? "latest");
    const to = hexBlock(filter.toBlock ?? "latest");
    if (from === undefined || to === undefined) return false;
    if (from !== null && to !== null && (to < from || to - from > 1000n)) return false;
    if (filter.topics !== undefined && (!Array.isArray(filter.topics) || filter.topics.length > 4)) return false;
  }
  if (method === "eth_feeHistory") {
    const count = typeof arr[0] === "string" ? Number.parseInt(arr[0], 16) : arr[0];
    if (!Number.isSafeInteger(count) || count < 1 || count > 100) return false;
  }
  if (chain === "solana") {
    if (method === "getMultipleAccounts" && (!Array.isArray(arr[0]) || arr[0].length > 20)) return false;
    if (method === "getSignaturesForAddress") {
      const limit = arr[1]?.limit;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) return false;
    }
    if (method === "getBlocksWithLimit") {
      const limit = arr[1];
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return false;
    }
  }
  return true;
}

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
 * Strict JSON-RPC 2.0 shape, supported chain only, allowlisted method,
 * bounded params and weighted total cost. Returns
 * { allowed, method, cost, reason }.
 */
export function rpcProxyDecision(chain, body) {
  const isSolana = chain === "solana";
  if (!isSolana && !SUPPORTED_EVM_CHAIN_IDS.has(Number(chain))) {
    return { allowed: false, method: null, cost: 0, reason: "unsupported_chain" };
  }
  const allowlist = isSolana ? SOLANA_READ_METHODS : EVM_READ_METHODS;
  const requests = Array.isArray(body) ? body : [body];
  if (requests.length === 0 || requests.length > MAX_RPC_BATCH) {
    return { allowed: false, method: null, cost: 0, reason: "batch_size" };
  }
  let cost = 0;
  for (const request of requests) {
    const method = request && typeof request === "object" ? request.method : undefined;
    if (typeof method !== "string" || !allowlist.has(method)) {
      return { allowed: false, method: typeof method === "string" ? method : null, cost, reason: "method_not_allowed" };
    }
    if (request.jsonrpc !== "2.0"
      || !(typeof request.id === "string" || typeof request.id === "number" || request.id === null)
      || (typeof request.id === "string" && request.id.length > 128)
      || !validateParams(chain, method, request.params)) {
      return { allowed: false, method, cost, reason: "invalid_params" };
    }
    cost += rpcMethodCost(method);
    if (cost > MAX_RPC_COST) {
      return { allowed: false, method, cost, reason: "cost_budget" };
    }
  }
  return { allowed: true, method: null, cost, reason: null };
}
