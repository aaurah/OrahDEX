/**
 * Read-only allowlist + method-specific param schemas for the public
 * JSON-RPC proxy (R17-3, residual RPC-07).
 *
 * The proxy exists so the frontend can read chain state without exposing
 * provider API keys. It must never relay signed transactions, signing,
 * debug/trace/admin methods, or airdrops: broadcast belongs to the user's
 * connected wallet provider. Anything not listed is refused, including
 * inside batches, so a new provider method fails closed by default.
 *
 * RPC-07: allowlisting the method name is not enough. Every method has a
 * strict positional param schema (arity, types, formats, array/object
 * bounds, no unknown keys, no state/block overrides), dynamic block tags
 * cannot widen a range scan past its bound, and expensive methods carry
 * a weighted cost — scaled by the actual work requested (log range,
 * full-transaction blocks, proof keys, program-account filters, …) —
 * charged against both a per-request batch budget and a per-client
 * rolling budget (see createRpcCostLimiter).
 */

export const MAX_RPC_BATCH = 20;
export const MAX_RPC_COST = 50;
export const MAX_RPC_PARAMS_BYTES = 65_536;
export const MAX_RPC_LOG_RANGE = 1_000;
export const RPC_COST_WINDOW_MS = 60_000;
export const RPC_COST_BUDGET_PER_WINDOW = 3_000;
export const SUPPORTED_EVM_CHAIN_IDS = new Set([1, 56, 137, 8453, 42161, 10, 43114]);

// ── Primitive validators ─────────────────────────────────────────────────────

const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH32 = /^0x[0-9a-fA-F]{64}$/;
// Canonical JSON-RPC quantity: 0x0, or 0x followed by hex with no leading
// zero. Loose forms ("0x01", "1", 1.5, "0x") are refused, not normalised.
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

const isAddress = (v) => typeof v === "string" && ADDRESS.test(v);
const isHash = (v) => typeof v === "string" && HASH32.test(v);
const isQuantity = (v, maxHexDigits = 64) =>
  typeof v === "string" && QUANTITY.test(v) && v.length - 2 <= maxHexDigits;
const quantityValue = (v) => BigInt(v);
const isHexData = (v, maxBytes) =>
  typeof v === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(v) && (v.length - 2) / 2 <= maxBytes;
const isPubkey = (v) => typeof v === "string" && v.length >= 32 && v.length <= 44 && BASE58.test(v);
const isSignature = (v) => typeof v === "string" && v.length >= 64 && v.length <= 88 && BASE58.test(v);
const isSlot = (v) => Number.isSafeInteger(v) && v >= 0;
const isCommitment = (v) => v === "processed" || v === "confirmed" || v === "finalized";
const isBase64 = (v, maxChars) =>
  typeof v === "string" && v.length > 0 && v.length <= maxChars
  && /^[A-Za-z0-9+/]+={0,2}$/.test(v) && v.length % 4 === 0;

function onlyKeys(obj, allowed) {
  return Object.keys(obj).every((k) => allowed.has(k));
}

/**
 * Block tag: a named tag, a canonical quantity, or the EIP-1898 object
 * form. Returns { kind: "dynamic"|"number"|"hash", value } or null.
 * "earliest" is a dynamic tag here: it pins genesis, so any range that
 * touches it (or mixes a number with a moving tag) is unbounded work.
 */
function parseBlockTag(v, { allowHash = false } = {}) {
  if (v === "latest" || v === "pending" || v === "safe" || v === "finalized" || v === "earliest") {
    return { kind: "dynamic", value: v };
  }
  if (isQuantity(v, 12)) return { kind: "number", value: quantityValue(v) };
  if (allowHash && isPlainObject(v)) {
    if (onlyKeys(v, new Set(["blockNumber", "blockHash", "requireCanonical"]))) {
      if (v.blockNumber !== undefined && v.blockHash === undefined) {
        return isQuantity(v.blockNumber, 12)
          ? { kind: "number", value: quantityValue(v.blockNumber) } : null;
      }
      if (isHash(v.blockHash) && v.blockNumber === undefined
        && (v.requireCanonical === undefined || typeof v.requireCanonical === "boolean")) {
        return { kind: "hash", value: v.blockHash };
      }
    }
  }
  return null;
}
const isBlockTag = (v, opts) => parseBlockTag(v, opts) !== null;

/** Index params (tx/uncle index): canonical quantity, sanely bounded. */
const isIndex = (v) => isQuantity(v, 8) && quantityValue(v) <= 100_000n;

// ── EVM schemas ──────────────────────────────────────────────────────────────

const NO_PARAM_METHODS = new Set([
  "eth_blockNumber", "eth_chainId", "eth_gasPrice", "eth_maxPriorityFeePerGas",
  "eth_protocolVersion", "eth_syncing", "net_listening", "net_peerCount",
  "net_version", "web3_clientVersion",
]);

function validateCallObject(call) {
  if (!isPlainObject(call)) return false;
  if (!onlyKeys(call, new Set([
    "from", "to", "data", "input", "value", "gas", "gasPrice",
    "maxFeePerGas", "maxPriorityFeePerGas", "accessList", "chainId", "type",
  ]))) return false;
  // A destination is mandatory: contract-creation simulation through the
  // public proxy is unbounded deployment work with no frontend caller.
  if (!isAddress(call.to)) return false;
  if (call.from !== undefined && !isAddress(call.from)) return false;
  if (call.data !== undefined && call.input !== undefined) return false;
  const data = call.data ?? call.input;
  if (data !== undefined && !isHexData(data, 32_768)) return false;
  if (call.value !== undefined && !isQuantity(call.value)) return false;
  // Gas is capped so a simulation cannot request block-limit-plus work.
  if (call.gas !== undefined && (!isQuantity(call.gas, 12) || quantityValue(call.gas) > 10_000_000n)) return false;
  for (const fee of ["gasPrice", "maxFeePerGas", "maxPriorityFeePerGas"]) {
    if (call[fee] !== undefined && !isQuantity(call[fee], 32)) return false;
  }
  if (call.chainId !== undefined && !isQuantity(call.chainId, 12)) return false;
  if (call.type !== undefined && !isQuantity(call.type, 2)) return false;
  if (call.accessList !== undefined) {
    if (!Array.isArray(call.accessList) || call.accessList.length > 100) return false;
    for (const entry of call.accessList) {
      if (!isPlainObject(entry) || !onlyKeys(entry, new Set(["address", "storageKeys"]))) return false;
      if (!isAddress(entry.address)) return false;
      if (!Array.isArray(entry.storageKeys) || entry.storageKeys.length > 100
        || !entry.storageKeys.every(isHash)) return false;
    }
  }
  return true;
}

function validateLogFilter(filter) {
  if (!isPlainObject(filter)) return false;
  if (!onlyKeys(filter, new Set(["fromBlock", "toBlock", "address", "topics", "blockHash"]))) return false;
  if (filter.address !== undefined) {
    const addrs = Array.isArray(filter.address) ? filter.address : [filter.address];
    if (addrs.length === 0 || addrs.length > 10 || !addrs.every(isAddress)) return false;
  }
  if (filter.topics !== undefined) {
    if (!Array.isArray(filter.topics) || filter.topics.length > 4) return false;
    for (const topic of filter.topics) {
      if (topic === null || isHash(topic)) continue;
      if (Array.isArray(topic) && topic.length > 0 && topic.length <= 10 && topic.every(isHash)) continue;
      return false;
    }
  }
  if (filter.blockHash !== undefined) {
    // A single pinned block; range tags alongside it are ambiguous work.
    return isHash(filter.blockHash)
      && filter.fromBlock === undefined && filter.toBlock === undefined;
  }
  const from = parseBlockTag(filter.fromBlock ?? "latest");
  const to = parseBlockTag(filter.toBlock ?? "latest");
  if (!from || !to || from.kind === "hash" || to.kind === "hash") return false;
  if (from.kind === "number" && to.kind === "number") {
    return to.value >= from.value && to.value - from.value <= BigInt(MAX_RPC_LOG_RANGE);
  }
  // Dynamic tags are bounded only when both ends are the same moving
  // tag (a single block). Numeric→latest, earliest→latest, latest→
  // pending etc. can span the whole chain and are refused: callers must
  // pin an explicit numeric range (the frontend discovery scan does).
  return from.kind === "dynamic" && to.kind === "dynamic"
    && from.value === to.value && from.value !== "earliest";
}

function logRangeBlocks(filter) {
  if (!isPlainObject(filter) || filter.blockHash !== undefined) return 1;
  const from = parseBlockTag(filter.fromBlock ?? "latest");
  const to = parseBlockTag(filter.toBlock ?? "latest");
  if (from?.kind === "number" && to?.kind === "number") return Number(to.value - from.value) + 1;
  return 1;
}

function validateEvmParams(method, params) {
  if (NO_PARAM_METHODS.has(method)) return params.length === 0;
  switch (method) {
    case "web3_sha3":
      return params.length === 1 && isHexData(params[0], 8_192);
    case "eth_getBalance":
    case "eth_getCode":
    case "eth_getTransactionCount":
      return (params.length === 1 || params.length === 2)
        && isAddress(params[0])
        && (params.length === 1 || isBlockTag(params[1], { allowHash: true }));
    case "eth_getStorageAt":
      return params.length === 3 && isAddress(params[0])
        && (isQuantity(params[1]) || isHash(params[1]))
        && isBlockTag(params[2], { allowHash: true });
    case "eth_call":
    case "eth_estimateGas":
      // No third param: state/block overrides are refused outright.
      return (params.length === 1 || params.length === 2)
        && validateCallObject(params[0])
        && (params.length === 1 || isBlockTag(params[1], { allowHash: true }));
    case "eth_feeHistory": {
      if (params.length < 2 || params.length > 3) return false;
      const count = isQuantity(params[0], 8) ? quantityValue(params[0]) : null;
      if (count === null || count < 1n || count > 100n) return false;
      const newest = parseBlockTag(params[1]);
      if (!newest || newest.value === "earliest") return false;
      if (params.length === 3) {
        const pct = params[2];
        if (!Array.isArray(pct) || pct.length > 10) return false;
        if (!pct.every((p) => typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 100)) return false;
      }
      return true;
    }
    case "eth_getBlockByHash":
      return params.length === 2 && isHash(params[0]) && typeof params[1] === "boolean";
    case "eth_getBlockByNumber":
      return params.length === 2 && isBlockTag(params[0]) && typeof params[1] === "boolean";
    case "eth_getBlockTransactionCountByHash":
    case "eth_getUncleCountByBlockHash":
      return params.length === 1 && isHash(params[0]);
    case "eth_getBlockTransactionCountByNumber":
    case "eth_getUncleCountByBlockNumber":
      return params.length === 1 && isBlockTag(params[0]);
    case "eth_getLogs":
      return params.length === 1 && validateLogFilter(params[0]);
    case "eth_getProof":
      return params.length === 3 && isAddress(params[0])
        && Array.isArray(params[1]) && params[1].length <= 20
        && params[1].every((k) => isHash(k) || isQuantity(k))
        && isBlockTag(params[2]);
    case "eth_getTransactionByBlockHashAndIndex":
    case "eth_getUncleByBlockHashAndIndex":
      return params.length === 2 && isHash(params[0]) && isIndex(params[1]);
    case "eth_getTransactionByBlockNumberAndIndex":
    case "eth_getUncleByBlockNumberAndIndex":
      return params.length === 2 && isBlockTag(params[0]) && isIndex(params[1]);
    case "eth_getTransactionByHash":
    case "eth_getTransactionReceipt":
      return params.length === 1 && isHash(params[0]);
    default:
      return false;
  }
}

// ── Solana schemas ───────────────────────────────────────────────────────────

const SOLANA_CONFIG_KEYS = new Set([
  "commitment", "encoding", "minContextSlot", "dataSlice",
  "maxSupportedTransactionVersion", "transactionDetails", "rewards",
  "searchTransactionHistory", "sigVerify", "replaceRecentBlockhash",
  "accounts", "limit", "before", "until", "identity", "range",
  "votePubkey", "keepUnstakedDelinquents", "delinquentSlotDistance",
  "filter", "excludeNonCirculatingAccountsList", "withContext", "filters",
]);
const SOLANA_ENCODINGS = new Set(["base58", "base64", "base64+zstd", "jsonParsed", "json"]);

function validateDataSlice(v) {
  return isPlainObject(v) && onlyKeys(v, new Set(["offset", "length"]))
    && isSlot(v.offset) && v.offset <= 10_000_000
    && Number.isSafeInteger(v.length) && v.length >= 0 && v.length <= 10_240;
}

function validateSolanaConfig(config, extraKeys = []) {
  if (config === undefined) return true;
  if (!isPlainObject(config)) return false;
  const allowed = new Set([...SOLANA_CONFIG_KEYS, ...extraKeys]);
  if (!onlyKeys(config, allowed)) return false;
  if (config.commitment !== undefined && !isCommitment(config.commitment)) return false;
  if (config.encoding !== undefined && !SOLANA_ENCODINGS.has(config.encoding)) return false;
  if (config.minContextSlot !== undefined && !isSlot(config.minContextSlot)) return false;
  if (config.dataSlice !== undefined && !validateDataSlice(config.dataSlice)) return false;
  if (config.maxSupportedTransactionVersion !== undefined
    && config.maxSupportedTransactionVersion !== 0) return false;
  if (config.transactionDetails !== undefined
    && !["full", "accounts", "signatures", "none"].includes(config.transactionDetails)) return false;
  for (const bool of ["rewards", "searchTransactionHistory", "sigVerify",
    "replaceRecentBlockhash", "keepUnstakedDelinquents",
    "excludeNonCirculatingAccountsList", "withContext"]) {
    if (config[bool] !== undefined && typeof config[bool] !== "boolean") return false;
  }
  if (config.limit !== undefined
    && (!Number.isSafeInteger(config.limit) || config.limit < 1 || config.limit > 100)) return false;
  if (config.before !== undefined && !isSignature(config.before)) return false;
  if (config.until !== undefined && !isSignature(config.until)) return false;
  if (config.identity !== undefined && !isPubkey(config.identity)) return false;
  if (config.votePubkey !== undefined && !isPubkey(config.votePubkey)) return false;
  if (config.delinquentSlotDistance !== undefined
    && (!Number.isSafeInteger(config.delinquentSlotDistance)
      || config.delinquentSlotDistance < 0 || config.delinquentSlotDistance > 10_000)) return false;
  if (config.filter !== undefined
    && config.filter !== "circulating" && config.filter !== "nonCirculating") return false;
  if (config.range !== undefined) {
    const r = config.range;
    if (!isPlainObject(r) || !onlyKeys(r, new Set(["firstSlot", "lastSlot"]))) return false;
    if (!isSlot(r.firstSlot)) return false;
    if (r.lastSlot !== undefined
      && (!isSlot(r.lastSlot) || r.lastSlot < r.firstSlot || r.lastSlot - r.firstSlot > 10_000)) return false;
  }
  if (config.accounts !== undefined) {
    const a = config.accounts;
    if (!isPlainObject(a) || !onlyKeys(a, new Set(["encoding", "addresses"]))) return false;
    if (a.encoding !== undefined && !SOLANA_ENCODINGS.has(a.encoding)) return false;
    if (!Array.isArray(a.addresses) || a.addresses.length > 20 || !a.addresses.every(isPubkey)) return false;
  }
  if (config.filters !== undefined) {
    if (!Array.isArray(config.filters) || config.filters.length === 0 || config.filters.length > 4) return false;
    for (const f of config.filters) {
      if (!isPlainObject(f)) return false;
      if (f.dataSize !== undefined) {
        if (!onlyKeys(f, new Set(["dataSize"]))
          || !Number.isSafeInteger(f.dataSize) || f.dataSize < 0 || f.dataSize > 10_000_000) return false;
      } else if (f.memcmp !== undefined) {
        const m = f.memcmp;
        if (!onlyKeys(f, new Set(["memcmp"])) || !isPlainObject(m)
          || !onlyKeys(m, new Set(["offset", "bytes", "encoding"]))) return false;
        if (!isSlot(m.offset) || m.offset > 10_000_000) return false;
        if (typeof m.bytes !== "string" || m.bytes.length === 0 || m.bytes.length > 128) return false;
        if (m.encoding !== undefined && m.encoding !== "base58" && m.encoding !== "base64") return false;
        if ((m.encoding ?? "base58") === "base58" && !BASE58.test(m.bytes)) return false;
      } else return false;
    }
  }
  return true;
}

const SOLANA_NO_PARAM = new Set([
  "getClusterNodes", "getEpochSchedule", "getFirstAvailableBlock",
  "getGenesisHash", "getHealth", "getHighestSnapshotSlot", "getIdentity",
  "getInflationRate", "getMaxRetransmitSlot", "getMaxShredInsertSlot", "getVersion",
]);
const SOLANA_CONFIG_ONLY = new Set([
  "getBlockHeight", "getEpochInfo", "getInflationGovernor",
  "getLatestBlockhash", "getSlot", "getSlotLeader",
  "getStakeMinimumDelegation", "getTransactionCount",
]);
const SOLANA_PUBKEY_CONFIG = new Set([
  "getAccountInfo", "getBalance", "getTokenAccountBalance", "getTokenSupply",
  "getTokenLargestAccounts",
]);

function validateSolanaParams(method, params) {
  if (SOLANA_NO_PARAM.has(method)) return params.length === 0;
  if (SOLANA_CONFIG_ONLY.has(method)) {
    return params.length <= 1 && validateSolanaConfig(params[0]);
  }
  if (SOLANA_PUBKEY_CONFIG.has(method)) {
    return params.length >= 1 && params.length <= 2
      && isPubkey(params[0]) && validateSolanaConfig(params[1]);
  }
  switch (method) {
    case "getBlock":
      return params.length >= 1 && params.length <= 2
        && isSlot(params[0]) && validateSolanaConfig(params[1]);
    case "getBlockCommitment":
    case "getBlockTime":
      return params.length === 1 && isSlot(params[0]);
    case "getBlockProduction":
    case "getLeaderSchedule":
      // Leader schedule optionally takes a slot first.
      if (method === "getLeaderSchedule" && params.length > 0
        && (isSlot(params[0]) || params[0] === null)) {
        return params.length <= 2 && validateSolanaConfig(params[1]);
      }
      return params.length <= 1 && validateSolanaConfig(params[0]);
    case "getBlocks":
      // End slot is mandatory: start-only scans to the moving head.
      return params.length >= 2 && params.length <= 3
        && isSlot(params[0]) && isSlot(params[1])
        && params[1] >= params[0] && params[1] - params[0] <= 100
        && validateSolanaConfig(params[2]);
    case "getBlocksWithLimit":
      return params.length >= 2 && params.length <= 3
        && isSlot(params[0])
        && Number.isSafeInteger(params[1]) && params[1] >= 1 && params[1] <= 100
        && validateSolanaConfig(params[2]);
    case "getFeeForMessage":
      return params.length >= 1 && params.length <= 2
        && isBase64(params[0], 8_192) && validateSolanaConfig(params[1]);
    case "getInflationReward":
      return params.length >= 1 && params.length <= 2
        && Array.isArray(params[0]) && params[0].length > 0 && params[0].length <= 20
        && params[0].every(isPubkey) && validateSolanaConfig(params[1]);
    case "getLargestAccounts":
    case "getSupply":
    case "getVoteAccounts":
      return params.length <= 1 && validateSolanaConfig(params[0]);
    case "getMinimumBalanceForRentExemption":
      return params.length >= 1 && params.length <= 2
        && Number.isSafeInteger(params[0]) && params[0] >= 0 && params[0] <= 1_000_000
        && validateSolanaConfig(params[1]);
    case "getMultipleAccounts":
      return params.length >= 1 && params.length <= 2
        && Array.isArray(params[0]) && params[0].length > 0 && params[0].length <= 20
        && params[0].every(isPubkey) && validateSolanaConfig(params[1]);
    case "getProgramAccounts":
      // The most expensive read on the proxy: a filter is mandatory so
      // an unfiltered full-program scan can never be requested, and the
      // weighted cost (50) consumes the whole per-request budget.
      return params.length >= 1 && params.length <= 2
        && isPubkey(params[0])
        && isPlainObject(params[1])
        && Array.isArray(params[1].filters) && params[1].filters.length > 0
        && validateSolanaConfig(params[1]);
    case "getRecentPerformanceSamples":
      return params.length <= 1
        && (params.length === 0
          || (Number.isSafeInteger(params[0]) && params[0] >= 1 && params[0] <= 100));
    case "getRecentPrioritizationFees":
      return params.length <= 1
        && (params.length === 0
          || (Array.isArray(params[0]) && params[0].length <= 20 && params[0].every(isPubkey)));
    case "getSignatureStatuses":
      return params.length >= 1 && params.length <= 2
        && Array.isArray(params[0]) && params[0].length > 0 && params[0].length <= 100
        && params[0].every(isSignature) && validateSolanaConfig(params[1]);
    case "getSignaturesForAddress":
      return params.length >= 1 && params.length <= 2
        && isPubkey(params[0]) && validateSolanaConfig(params[1]);
    case "getSlotLeaders":
      return params.length === 2 && isSlot(params[0])
        && Number.isSafeInteger(params[1]) && params[1] >= 1 && params[1] <= 100;
    case "getTokenAccountsByDelegate":
    case "getTokenAccountsByOwner": {
      if (params.length < 2 || params.length > 3 || !isPubkey(params[0])) return false;
      const filter = params[1];
      if (!isPlainObject(filter) || !onlyKeys(filter, new Set(["mint", "programId"]))) return false;
      const hasMint = filter.mint !== undefined;
      const hasProgram = filter.programId !== undefined;
      if (hasMint === hasProgram) return false; // exactly one selector
      if (hasMint && !isPubkey(filter.mint)) return false;
      if (hasProgram && !isPubkey(filter.programId)) return false;
      return validateSolanaConfig(params[2]);
    }
    case "getTransaction":
      return params.length >= 1 && params.length <= 2
        && isSignature(params[0]) && validateSolanaConfig(params[1]);
    case "isBlockhashValid":
      return params.length >= 1 && params.length <= 2
        && isPubkey(params[0]) && validateSolanaConfig(params[1]);
    case "simulateTransaction":
      return params.length >= 1 && params.length <= 2
        && (isBase64(params[0], 8_192)
          || (typeof params[0] === "string" && params[0].length <= 8_192 && BASE58.test(params[0])))
        && validateSolanaConfig(params[1]);
    default:
      return false;
  }
}

// ── Allowlist ────────────────────────────────────────────────────────────────

const EVM_READ_METHODS = new Set([
  ...NO_PARAM_METHODS,
  "eth_call", "eth_estimateGas", "eth_feeHistory", "eth_getBalance",
  "eth_getBlockByHash", "eth_getBlockByNumber",
  "eth_getBlockTransactionCountByHash", "eth_getBlockTransactionCountByNumber",
  "eth_getCode", "eth_getLogs", "eth_getProof", "eth_getStorageAt",
  "eth_getTransactionByBlockHashAndIndex",
  "eth_getTransactionByBlockNumberAndIndex", "eth_getTransactionByHash",
  "eth_getTransactionCount", "eth_getTransactionReceipt",
  "eth_getUncleByBlockHashAndIndex", "eth_getUncleByBlockNumberAndIndex",
  "eth_getUncleCountByBlockHash", "eth_getUncleCountByBlockNumber",
  "web3_sha3",
]);

const SOLANA_READ_METHODS = new Set([
  ...SOLANA_NO_PARAM, ...SOLANA_CONFIG_ONLY, ...SOLANA_PUBKEY_CONFIG,
  "getBlock", "getBlockCommitment", "getBlockProduction", "getBlockTime",
  "getBlocks", "getBlocksWithLimit", "getFeeForMessage",
  "getInflationReward", "getLargestAccounts", "getLeaderSchedule",
  "getMinimumBalanceForRentExemption", "getMultipleAccounts",
  "getProgramAccounts", "getRecentPerformanceSamples",
  "getRecentPrioritizationFees", "getSignatureStatuses",
  "getSignaturesForAddress", "getSlotLeaders", "getSupply",
  "getTokenAccountsByDelegate", "getTokenAccountsByOwner",
  "getTransaction", "getVoteAccounts", "isBlockhashValid",
  "simulateTransaction",
]);

// ── Weighted cost (RPC-07) ───────────────────────────────────────────────────
// Base cost per method; rpcMethodCost scales it by the work actually
// requested. A batch of cheap point reads stays cheap; one expensive
// scan can consume the whole MAX_RPC_COST budget on its own.

const METHOD_COST = {
  eth_getLogs: 20, eth_getProof: 20, eth_call: 5, eth_estimateGas: 5,
  eth_feeHistory: 10, eth_getBlockByHash: 5, eth_getBlockByNumber: 5,
  eth_getCode: 2, eth_getStorageAt: 2,
  simulateTransaction: 20, getBlock: 10, getMultipleAccounts: 5,
  getSignaturesForAddress: 10, getTokenAccountsByOwner: 20,
  getTokenAccountsByDelegate: 20, getProgramAccounts: 50,
  getLeaderSchedule: 20, getBlockProduction: 20, getLargestAccounts: 20,
  getClusterNodes: 10, getVoteAccounts: 10, getSupply: 10,
  getTokenLargestAccounts: 10, getInflationReward: 10,
  getSignatureStatuses: 5, getTransaction: 5, getBlocks: 5,
  getBlocksWithLimit: 5, getRecentPerformanceSamples: 5,
};

export function rpcMethodCost(method, params = []) {
  let cost = METHOD_COST[method] ?? 1;
  const arr = Array.isArray(params) ? params : [];
  switch (method) {
    case "eth_getLogs": {
      const filter = isPlainObject(arr[0]) ? arr[0] : {};
      cost += Math.floor(logRangeBlocks(filter) / 100);
      const addrs = Array.isArray(filter.address) ? filter.address.length : 1;
      cost += Math.max(0, addrs - 1) * 2;
      const topicOptions = Array.isArray(filter.topics)
        ? filter.topics.reduce((n, t) => n + (Array.isArray(t) ? t.length : 1), 0) : 0;
      cost += Math.max(0, topicOptions - 4);
      break;
    }
    case "eth_getBlockByHash":
    case "eth_getBlockByNumber":
      if (arr[1] === true) cost += 15; // full transaction bodies
      break;
    case "eth_getProof":
      cost += Array.isArray(arr[1]) ? arr[1].length : 0;
      break;
    case "eth_call":
    case "eth_estimateGas": {
      const call = isPlainObject(arr[0]) ? arr[0] : {};
      const data = call.data ?? call.input;
      if (typeof data === "string") cost += Math.floor(data.length / 8_192);
      if (Array.isArray(call.accessList)) {
        cost += Math.ceil(call.accessList.length / 10);
        cost += Math.ceil(call.accessList.reduce(
          (n, e) => n + (Array.isArray(e?.storageKeys) ? e.storageKeys.length : 0), 0) / 50);
      }
      break;
    }
    case "eth_feeHistory": {
      const count = isQuantity(arr[0], 8) ? Number(quantityValue(arr[0])) : 0;
      cost += Math.floor(count / 25);
      cost += Array.isArray(arr[2]) ? arr[2].length : 0;
      break;
    }
    case "getBlock":
      if (arr[1]?.transactionDetails === "full" || arr[1]?.transactionDetails === undefined) cost += 20;
      if (arr[1]?.rewards) cost += 5;
      break;
    case "getMultipleAccounts":
      cost += Math.ceil((Array.isArray(arr[0]) ? arr[0].length : 0) / 5);
      break;
    case "getSignatureStatuses":
      cost += Math.ceil((Array.isArray(arr[0]) ? arr[0].length : 0) / 25);
      if (arr[1]?.searchTransactionHistory) cost += 15;
      break;
    case "getSignaturesForAddress":
      cost += Math.ceil(((arr[1]?.limit ?? 100)) / 25);
      break;
    case "getBlocks":
      cost += Math.ceil(Math.max(0, (arr[1] ?? 0) - (arr[0] ?? 0)) / 25);
      break;
    case "getBlocksWithLimit":
    case "getSlotLeaders":
    case "getRecentPerformanceSamples":
      cost += Math.ceil((arr[method === "getRecentPerformanceSamples" ? 0 : 1] ?? 0) / 25);
      break;
    case "getInflationReward":
      cost += Math.ceil((Array.isArray(arr[0]) ? arr[0].length : 0) / 5);
      break;
    case "simulateTransaction":
      if (arr[1]?.sigVerify) cost += 10;
      if (Array.isArray(arr[1]?.accounts?.addresses)) {
        cost += Math.ceil(arr[1].accounts.addresses.length / 5);
      }
      break;
    case "getSupply":
      if (arr[0]?.excludeNonCirculatingAccountsList) cost += 10;
      break;
    default:
      break;
  }
  return cost;
}

// ── Decision ─────────────────────────────────────────────────────────────────

function paramsBytes(params) {
  try { return JSON.stringify(params ?? null).length; } catch { return Infinity; }
}

/**
 * Validate a JSON-RPC request body (single or batch) for the proxy.
 * Strict JSON-RPC 2.0 shape, supported chain only, allowlisted method,
 * method-specific param schema, bounded params and weighted total cost.
 * Returns { allowed, method, cost, reason }.
 */
export function rpcProxyDecision(chain, body) {
  const isSolana = chain === "solana";
  if (!isSolana && !(typeof chain === "string" && /^(0|[1-9]\d*)$/.test(chain)
    && SUPPORTED_EVM_CHAIN_IDS.has(Number(chain)))) {
    return { allowed: false, method: null, cost: 0, reason: "unsupported_chain" };
  }
  const allowlist = isSolana ? SOLANA_READ_METHODS : EVM_READ_METHODS;
  const requests = Array.isArray(body) ? body : [body];
  if (requests.length === 0 || requests.length > MAX_RPC_BATCH) {
    return { allowed: false, method: null, cost: 0, reason: "batch_size" };
  }
  let cost = 0;
  const seenIds = new Set();
  for (const request of requests) {
    const method = isPlainObject(request) ? request.method : undefined;
    if (typeof method !== "string" || !allowlist.has(method)) {
      return { allowed: false, method: typeof method === "string" ? method : null, cost, reason: "method_not_allowed" };
    }
    const params = request.params === undefined ? [] : request.params;
    const idOk = typeof request.id === "string" || request.id === null
      || (typeof request.id === "number" && Number.isSafeInteger(request.id));
    if (!onlyKeys(request, new Set(["jsonrpc", "id", "method", "params"]))
      || request.jsonrpc !== "2.0"
      || !("id" in request) || !idOk
      || (typeof request.id === "string" && request.id.length > 128)
      || !Array.isArray(params)
      || paramsBytes(params) > MAX_RPC_PARAMS_BYTES
      || !(isSolana ? validateSolanaParams(method, params) : validateEvmParams(method, params))) {
      return { allowed: false, method, cost, reason: "invalid_params" };
    }
    // Duplicate ids make batch responses ambiguous; refuse them.
    const idKey = `${typeof request.id}:${String(request.id)}`;
    if (seenIds.has(idKey)) {
      return { allowed: false, method, cost, reason: "duplicate_id" };
    }
    seenIds.add(idKey);
    cost += rpcMethodCost(method, params);
    if (cost > MAX_RPC_COST) {
      return { allowed: false, method, cost, reason: "cost_budget" };
    }
  }
  return { allowed: true, method: null, cost, reason: null };
}

/**
 * Per-client rolling weighted-cost budget (RPC-07). The per-request
 * batch cap alone lets a client repeat max-cost batches at the global
 * request rate; this charges every admitted request's weighted cost
 * against a bounded per-key window. Memory is bounded: keys are pruned
 * as windows expire and the map is capped.
 */
export function createRpcCostLimiter({
  budget = RPC_COST_BUDGET_PER_WINDOW,
  windowMs = RPC_COST_WINDOW_MS,
  maxKeys = 10_000,
  now = () => Date.now(),
} = {}) {
  const buckets = new Map(); // key -> { windowStart, spent }
  function charge(key, cost) {
    const t = now();
    let bucket = buckets.get(key);
    if (!bucket || t - bucket.windowStart >= windowMs) {
      if (!bucket && buckets.size >= maxKeys) {
        // Prune expired windows; if still full, fail closed for new keys
        // rather than growing memory without bound.
        for (const [k, b] of buckets) {
          if (t - b.windowStart >= windowMs) buckets.delete(k);
        }
        if (buckets.size >= maxKeys) {
          return { allowed: false, retryAfterMs: windowMs, spent: budget };
        }
      }
      bucket = { windowStart: t, spent: 0 };
      buckets.set(key, bucket);
    }
    if (bucket.spent + cost > budget) {
      return {
        allowed: false,
        retryAfterMs: Math.max(1, bucket.windowStart + windowMs - t),
        spent: bucket.spent,
      };
    }
    bucket.spent += cost;
    return { allowed: true, retryAfterMs: 0, spent: bucket.spent };
  }
  return { charge, buckets };
}
