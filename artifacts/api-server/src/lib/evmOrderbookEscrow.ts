import { spotPilotDecision, evaluateOrderLimits, planExecutionCappedFill, parseSpotLimitConfig } from "./spotTradingFlags.mjs";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  formatUnits,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  parseUnits,
  stringToHex,
  toFunctionSelector,
  TransactionReceiptNotFoundError,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { mainnet } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { getTokenInfo, isNativeAsset } from "./tokenRegistry.js";
import { BoundedMap } from "./boundedMap.js";
import {
  serializedSettlementSubmission, assertRelayerNonceClear,
  recordSignedSettlement, markSettlementSubmission,
} from "./evmSettlementSubmission.js";
import {
  validateSettlementBinding, assertPriorsNotUndercounted, broadcastAfterProof,
  classifySettlementEvidence,
} from "./escrowRelayerGuard.mjs";
import { pool } from "@workspace/db";
import { hasOrderbookRelayerGasReserve, checkOrderbookRelayerGasReserve } from "./evmOrderbookDiagnostics.js";
import type { EvmReadClient } from "./publicRpc.js";

/**
 * Read-client injection (RPC-09): internal settlement callers use the
 * settlement endpoint client (default); public-traffic discovery must
 * pass the public-pool client so it cannot burn settlement quota.
 * Public-pool results never populate the settlement identity/asset
 * caches below.
 */
export type { EvmReadClient };

const CHAIN_ID = 1;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const ZERO_BYTES32 = `0x${"00".repeat(32)}` as Hex;
const PRICE_SCALE = 10n ** 18n;
const MIN_CONFIRMATIONS = 3n;
const MAX_RECOVERY_LOG_SCAN_BLOCKS = 1_000n;
const MAX_HISTORICAL_LOOKUP_BLOCKS = 50_000n;
// Recovery scans are user-triggered; retain dormant per-wallet cursors long
// enough to cover normal usage while bounding abandoned platform settings.
export const EVM_ORDERBOOK_RECOVERY_CURSOR_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export const ORDERBOOK_ESCROW_ABI = parseAbi([
  "function feeBps() view returns (uint16)",
  "function feeRecipient() view returns (address)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function paused() view returns (bool)",
  "function isRelayer(address) view returns (bool)",
  "function orders(bytes32) view returns (address maker,address baseToken,address quoteToken,uint256 originalBaseAmount,uint256 remainingBaseAmount,uint256 remainingEscrowAmount,uint256 limitPriceX18,uint64 expiresAt,uint8 side,bool active)",
  "function settledFills(bytes32) view returns (bool)",
  "function settledFillHashes(bytes32) view returns (bytes32)",
  "function deriveOrderId(address maker,bytes32 nonce) view returns (bytes32)",
  "function openOrder(bytes32 nonce,uint8 side,address baseToken,address quoteToken,uint256 baseAmount,uint256 quoteAmount,uint256 limitPriceX18,uint64 expiresAt) payable",
  "function settle(bytes32 settlementId,bytes32 buyOrderId,bytes32 sellOrderId,uint256 baseAmount,uint256 grossQuoteAmount)",
  "function cancel(bytes32 orderId)",
  "function setRelayer(address relayer,bool authorised)",
  "function pause()",
  "function unpause()",
  "function transferOwnership(address newOwner)",
  "function acceptOwnership()",
  "event OrderOpened(bytes32 indexed orderId,address indexed maker,uint8 side,address baseToken,address quoteToken,uint256 baseAmount,uint256 escrowAmount,uint256 limitPriceX18,uint64 expiresAt)",
  "event OrderSettled(bytes32 indexed settlementId,bytes32 indexed buyOrderId,bytes32 indexed sellOrderId,address buyer,address seller,uint256 baseAmount,uint256 grossQuoteAmount,uint256 feeAmount)",
  "event OrderCancelled(bytes32 indexed orderId,address indexed maker,uint256 refundAmount)",
  "event RelayerUpdated(address indexed relayer,bool authorised)",
  "event Paused(address indexed account)",
  "event Unpaused(address indexed account)",
  "event OwnershipTransferStarted(address indexed currentOwner,address indexed pendingOwner)",
  "event OwnershipTransferred(address indexed previousOwner,address indexed newOwner)",
]);
// The relayer/pause/derived-ID selectors distinguish the authorised-settle
// escrow from the legacy anyone-can-settle deployment, whose openOrder and
// settle selectors are otherwise identical. A legacy contract must never be
// reported as a verified settlement route.
const REQUIRED_ORDERBOOK_WRITE_FUNCTIONS = [
  "openOrder(bytes32,uint8,address,address,uint256,uint256,uint256,uint64)",
  "settle(bytes32,bytes32,bytes32,uint256,uint256)",
  "cancel(bytes32)",
  "isRelayer(address)",
  "paused()",
  "settledFillHashes(bytes32)",
  "deriveOrderId(address,bytes32)",
  "setRelayer(address,bool)",
  "pause()",
  "unpause()",
] as const;

function hasRequiredOrderbookWriteFunctions(bytecode: Hex): boolean {
  const runtime = bytecode.toLowerCase();
  return REQUIRED_ORDERBOOK_WRITE_FUNCTIONS.every(signature =>
    runtime.includes(toFunctionSelector(signature).slice(2).toLowerCase())
  );
}
const ORDER_SETTLED_EVENT = ORDERBOOK_ESCROW_ABI.find(
  (entry) => entry.type === "event" && entry.name === "OrderSettled",
) as any;
const ORDER_OPENED_TOPIC = keccak256(stringToHex(
  "OrderOpened(bytes32,address,uint8,address,address,uint256,uint256,uint256,uint64)",
));
const ORDER_CANCELLED_TOPIC = keccak256(stringToHex("OrderCancelled(bytes32,address,uint256)"));
const cancellationLookupCache = new BoundedMap<string, {
  checkedAt: number;
  result: { txHash: Hex; refundAmount: bigint } | null;
}>(2_000);
const CANCELLATION_LOOKUP_TTL_MS = 3_000;
const assetVerificationCache = new Map<string, { expiresAt: number; result: boolean }>();
const ASSET_VERIFICATION_TTL_MS = 60_000;
let mainnetRpcIdentityCache: { expiresAt: number; result: boolean } | null = null;
let mainnetRpcIdentityCheck: Promise<boolean> | null = null;

export interface OnchainOrderLockParams {
  chainId: number;
  walletAddress: string;
  nonce: string;
  txHash: string;
  side: "buy" | "sell";
  base: string;
  quote: string;
  quantity: string | number;
  price: string | number;
  expiresAt: number;
}

function getEscrowAddress(): Address | null {
  const address = process.env.EVM_ORDERBOOK_ESCROW_ETH?.trim();
  return address && isAddress(address) ? address : null;
}

export function getDeploymentBlock(): bigint | null {
  const value = process.env.EVM_ORDERBOOK_ESCROW_ETH_DEPLOY_BLOCK?.trim();
  return value && /^\d{1,12}$/.test(value) ? BigInt(value) : null;
}

export function publicClient() {
  return createPublicClient({
    chain: mainnet,
    transport: http(getEthRpcUrl(), { timeout: 8_000, retryCount: 0 }),
  });
}

export async function verifyEthereumMainnetRpc(client?: EvmReadClient): Promise<boolean> {
  if (client) {
    try { return await client.getChainId() === CHAIN_ID; } catch { return false; }
  }
  if (mainnetRpcIdentityCache && mainnetRpcIdentityCache.expiresAt > Date.now()) {
    return mainnetRpcIdentityCache.result;
  }
  if (mainnetRpcIdentityCheck) return mainnetRpcIdentityCheck;
  mainnetRpcIdentityCheck = (async () => {
    let result = false;
    try {
      result = await publicClient().getChainId() === CHAIN_ID;
    } catch {
      result = false;
    }
    mainnetRpcIdentityCache = { expiresAt: Date.now() + 10_000, result };
    return result;
  })();
  try {
    return await mainnetRpcIdentityCheck;
  } finally {
    mainnetRpcIdentityCheck = null;
  }
}

function getEthRpcUrl() {
  if (process.env.ETH_RPC_URL) return process.env.ETH_RPC_URL;
  if (process.env.ALCHEMY_API_KEY) {
    return `https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}`;
  }
  return "https://ethereum-rpc.publicnode.com";
}

function expandDecimal(value: string | number): string {
  const input = String(value).trim();
  if (!/[eE]/.test(input)) return input;
  const match = input.match(/^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/);
  if (!match) throw new Error("Invalid decimal amount");
  const sign = match[1] ?? "";
  const digits = `${match[2] ?? "0"}${match[3] ?? ""}`;
  const point = (match[2] ?? "0").length + Number(match[4]);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

function toUnits(value: string | number, decimals: number, roundUp = false): bigint {
  const text = expandDecimal(value);
  const negative = text.startsWith("-");
  if (negative) throw new Error("Amounts must be positive");
  const [whole = "0", fraction = ""] = text.split(".");
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction)) throw new Error("Invalid decimal amount");
  const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
  let result = parseUnits(kept ? `${whole}.${kept}` : whole, decimals);
  if (roundUp && /[1-9]/.test(fraction.slice(decimals))) result += 1n;
  return result;
}

function assetDetails(symbol: string): { address: Address; decimals: number } {
  if (isNativeAsset(CHAIN_ID, symbol)) return { address: ZERO_ADDRESS, decimals: 18 };
  const info = getTokenInfo(CHAIN_ID, symbol);
  if (!info) throw new Error(`${symbol} is not registered for Ethereum order settlement`);
  return { address: info.address as Address, decimals: info.decimals };
}

export function supportsEthereumOrderbookPair(base: string, quote: string): boolean {
  try {
    return assetDetails(base).decimals === 18 && assetDetails(quote).decimals === 18;
  } catch {
    return false;
  }
}

const ERC20_DECIMALS_ABI = parseAbi(["function decimals() view returns (uint8)"]);

export async function verifyEthereumOrderbookAsset(symbol: string, client?: EvmReadClient): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  const cached = client ? undefined : assetVerificationCache.get(normalized);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  let result = false;
  try {
    const readClient: EvmReadClient = client ?? (publicClient() as unknown as EvmReadClient);
    if (!await verifyEthereumMainnetRpc(client)) {
      result = false;
    } else if (isNativeAsset(CHAIN_ID, normalized)) {
      result = normalized === "ETH";
    } else {
      const token = getTokenInfo(CHAIN_ID, normalized);
      if (token && token.decimals === 18) {
        const address = token.address as Address;
        const [bytecode, decimals] = await Promise.all([
          readClient.getBytecode({ address }),
          readClient.readContract({
            address,
            abi: ERC20_DECIMALS_ABI,
            functionName: "decimals",
          }),
        ]);
        result = Boolean(bytecode && bytecode !== "0x" && Number(decimals) === token.decimals);
      }
    }
  } catch {
    result = false;
  }

  if (!client) assetVerificationCache.set(normalized, {
    expiresAt: Date.now() + ASSET_VERIFICATION_TTL_MS,
    result,
  });
  if (assetVerificationCache.size > 256) {
    const now = Date.now();
    for (const [key, value] of assetVerificationCache) {
      if (value.expiresAt <= now || assetVerificationCache.size > 192) {
        assetVerificationCache.delete(key);
      }
    }
  }
  return result;
}

export async function getVerifiedEthereumOrderbookAsset(symbol: string, client?: EvmReadClient): Promise<{
  symbol: string;
  address: string | null;
  decimals: number;
} | null> {
  const normalized = symbol.trim().toUpperCase();
  if (!await verifyEthereumOrderbookAsset(normalized, client)) return null;
  if (isNativeAsset(CHAIN_ID, normalized)) {
    return { symbol: normalized, address: null, decimals: 18 };
  }
  const token = getTokenInfo(CHAIN_ID, normalized);
  if (!token) return null;
  return { symbol: normalized, address: token.address, decimals: token.decimals };
}

function orderTerms(params: Pick<OnchainOrderLockParams, "side" | "base" | "quote" | "quantity" | "price">) {
  const baseAsset = assetDetails(params.base);
  const quoteAsset = assetDetails(params.quote);
  if (baseAsset.decimals !== 18 || quoteAsset.decimals !== 18) {
    throw new Error("Ethereum wallet order settlement currently supports 18-decimal tokens only");
  }
  const baseAmount = toUnits(params.quantity, baseAsset.decimals);
  const priceWad = toUnits(params.price, 18, params.side === "sell");
  let limitPriceX18 = priceWad * (10n ** BigInt(quoteAsset.decimals));
  const baseScale = 10n ** BigInt(baseAsset.decimals);
  if (limitPriceX18 % baseScale !== 0n && params.side === "sell") {
    limitPriceX18 = limitPriceX18 / baseScale + 1n;
  } else {
    limitPriceX18 /= baseScale;
  }
  if (baseAmount <= 0n || limitPriceX18 <= 0n) throw new Error("Order amount and limit price must be positive");
  const quoteAmount = (baseAmount * limitPriceX18 + PRICE_SCALE - 1n) / PRICE_SCALE;
  return {
    baseAsset,
    quoteAsset,
    baseAmount,
    quoteAmount: params.side === "buy" ? quoteAmount : 0n,
    escrowAmount: params.side === "buy" ? quoteAmount : baseAmount,
    limitPriceX18,
  };
}

export async function getDeployedOrderbookEscrowConfig(client?: EvmReadClient) {
  if (process.env.EVM_ORDERBOOK_ESCROW_ENABLED !== "true") {
    return { chainId: CHAIN_ID, available: false as const };
  }
  const address = getEscrowAddress();
  if (!address || getDeploymentBlock() == null) {
    return { chainId: CHAIN_ID, available: false as const };
  }
  try {
    const readClient: EvmReadClient = client ?? (publicClient() as unknown as EvmReadClient);
    const [rpcChainVerified, bytecode, feeBps] = await Promise.all([
      verifyEthereumMainnetRpc(client),
      readClient.getBytecode({ address }),
      readClient.readContract({
        address,
        abi: ORDERBOOK_ESCROW_ABI,
        functionName: "feeBps",
      }),
    ]);
    if (!rpcChainVerified || !bytecode || bytecode === "0x") {
      return { chainId: CHAIN_ID, available: false as const };
    }
    if (!hasRequiredOrderbookWriteFunctions(bytecode)) {
      return { chainId: CHAIN_ID, available: false as const };
    }
    // Read-only probes require the deployed contract to expose the same order
    // state interface used for reconciliation. A generic escrow with feeBps()
    // alone must never appear as an orderbook settlement route.
    const [, , paused, owner] = await Promise.all([
      readClient.readContract({
        address,
        abi: ORDERBOOK_ESCROW_ABI,
        functionName: "orders",
        args: [ZERO_BYTES32],
      }),
      readClient.readContract({
        address,
        abi: ORDERBOOK_ESCROW_ABI,
        functionName: "settledFills",
        args: [ZERO_BYTES32],
      }),
      readClient.readContract({
        address,
        abi: ORDERBOOK_ESCROW_ABI,
        functionName: "paused",
      }),
      readClient.readContract({
        address,
        abi: ORDERBOOK_ESCROW_ABI,
        functionName: "owner",
      }),
    ]);
    // E06: pin exact runtime bytecode + fee recipient/rate when configured;
    // selector probes alone never prove the reviewed logic is deployed.
    const pinnedHash = process.env.EVM_ORDERBOOK_ESCROW_RUNTIME_CODE_HASH?.trim().toLowerCase();
    if (pinnedHash && keccak256(bytecode).toLowerCase() !== pinnedHash) {
      return { chainId: CHAIN_ID, available: false as const };
    }
    const feeRecipient = await readClient.readContract({
      address, abi: ORDERBOOK_ESCROW_ABI, functionName: "feeRecipient",
    }).catch(() => ZERO_ADDRESS);
    const expectedRecipient = process.env.EVM_ORDERBOOK_FEE_RECIPIENT?.trim();
    if (expectedRecipient && (!isAddress(expectedRecipient) ||
        feeRecipient.toLowerCase() !== expectedRecipient.toLowerCase())) {
      return { chainId: CHAIN_ID, available: false as const };
    }
    if (BigInt(feeBps) !== 10n || owner === ZERO_ADDRESS) {
      return { chainId: CHAIN_ID, available: false as const };
    }
    // A paused escrow stays readable for recovery/cancellation reconciliation;
    // matching and new locks check `paused` separately below.
    return {
      chainId: CHAIN_ID, address, feeBps: Number(feeBps), owner, paused,
      available: true as const,
    };
  } catch {
    return { chainId: CHAIN_ID, available: false as const };
  }
}

export async function getEvmOrderbookEscrowConfig(client?: EvmReadClient) {
  if (process.env.EVM_ORDERBOOK_MATCHING_ENABLED !== "true") {
    return { chainId: CHAIN_ID, available: false as const, relayerStatus: "not_checked" as const, reason: "matching_disabled" as const };
  }
  const deployed = await getDeployedOrderbookEscrowConfig(client);
  if (!deployed.available) {
    return { chainId: CHAIN_ID, available: false as const, relayerStatus: "not_checked" as const, reason: "escrow_not_verified" as const };
  }
  // E06: identity pins are MANDATORY for matching/settlement readiness.
  // Read/recovery paths may inspect an unpinned deployment, but no new
  // settlement may be signed unless runtime bytecode hash, fee recipient
  // and owner are explicitly configured and match (checked in
  // getDeployedOrderbookEscrowConfig when present; absence fails here).
  const pinnedHash = process.env.EVM_ORDERBOOK_ESCROW_RUNTIME_CODE_HASH?.trim().toLowerCase() ?? "";
  const expectedRecipient = process.env.EVM_ORDERBOOK_FEE_RECIPIENT?.trim() ?? "";
  const expectedOwner = process.env.EVM_ORDERBOOK_ESCROW_OWNER?.trim() ?? "";
  if (!/^0x[0-9a-f]{64}$/.test(pinnedHash) || !isAddress(expectedRecipient) ||
      !isAddress(expectedOwner) ||
      deployed.owner.toLowerCase() !== expectedOwner.toLowerCase()) {
    return { chainId: CHAIN_ID, available: false as const, relayerStatus: "not_checked" as const, reason: "escrow_identity_unpinned" as const };
  }
  if (deployed.paused) {
    return { chainId: CHAIN_ID, available: false as const, relayerStatus: "not_checked" as const, reason: "escrow_paused" as const };
  }
  let account: ReturnType<typeof getRelayerAccount>;
  try {
    account = getRelayerAccount();
  } catch {
    // A missing or malformed key is a configuration error, not a gas shortage.
    return { chainId: CHAIN_ID, available: false as const, relayerStatus: "relayer_unavailable" as const, reason: "relayer_not_configured" as const };
  }
  if (account.address.toLowerCase() === deployed.owner.toLowerCase()) {
    return {
      chainId: CHAIN_ID,
      available: false as const,
      relayerStatus: "relayer_unavailable" as const,
      reason: "relayer_is_escrow_owner" as const,
    };
  }
  // R30 T1: relayer and trader wallets must be disjoint. The active
  // relayer (and a staged rotation relayer, when configured) may never
  // be an allowlisted pilot trader; an identity that cannot be derived
  // or proven disjoint fails closed here as at admission/settlement.
  const relayerAddresses = getOrderbookRelayerAddresses();
  const limitConfig = parseSpotLimitConfig(process.env);
  if (!relayerAddresses || limitConfig.error) {
    return {
      chainId: CHAIN_ID,
      available: false as const,
      relayerStatus: "relayer_unavailable" as const,
      reason: "relayer_check_failed" as const,
    };
  }
  if (relayerAddresses.some(address =>
      limitConfig.userAllowlist.includes(address.toLowerCase()))) {
    return {
      chainId: CHAIN_ID,
      available: false as const,
      relayerStatus: "relayer_unavailable" as const,
      reason: "relayer_is_trader" as const,
    };
  }
  try {
    const readClient: EvmReadClient = client ?? (publicClient() as unknown as EvmReadClient);
    const authorised = await readClient.readContract({
      address: deployed.address,
      abi: ORDERBOOK_ESCROW_ABI,
      functionName: "isRelayer",
      args: [account.address],
    });
    if (!authorised) {
      return { chainId: CHAIN_ID, available: false as const, relayerStatus: "relayer_unavailable" as const, reason: "relayer_not_authorised" as const };
    }
    const relayerStatus = await checkOrderbookRelayerGasReserve(
      () => readClient.getBalance({ address: account.address }),
      () => readClient.getGasPrice(),
    );
    if (relayerStatus === "insufficient_gas") {
      return { chainId: CHAIN_ID, available: false as const, relayerStatus, reason: "relayer_gas_low" as const };
    }
    if (relayerStatus !== "ready") {
      return { chainId: CHAIN_ID, available: false as const, relayerStatus, reason: "relayer_check_failed" as const };
    }
    return { ...deployed, relayerStatus, relayerAddress: account.address };
  } catch {
    return { chainId: CHAIN_ID, available: false as const, relayerStatus: "relayer_unavailable" as const, reason: "relayer_check_failed" as const };
  }
}

export async function verifyEvmOrderLock(params: OnchainOrderLockParams): Promise<{
  orderKey: Hex;
  fundingRef: string;
  escrowAddress: Address;
}> {
  if (params.chainId !== CHAIN_ID) throw new Error("Wallet-funded order settlement is currently supported on Ethereum mainnet only.");
  if (!/^0x[0-9a-fA-F]{40}$/.test(params.walletAddress)) throw new Error("Invalid EVM wallet address");
  if (!/^0x[0-9a-fA-F]{64}$/.test(params.txHash)) throw new Error("A confirmed escrow lock transaction is required");
  if (!Number.isSafeInteger(params.expiresAt) || params.expiresAt <= Math.floor(Date.now() / 1000)) {
    throw new Error("The signed order has expired");
  }

  const config = await getEvmOrderbookEscrowConfig();
  if (!config.available) throw new Error("Ethereum order escrow is not deployed and verified in app configuration");
  const orderKey = orderKeyFromNonce(params.nonce, params.walletAddress, config.address);
  const terms = orderTerms(params);
  const client = publicClient();
  const receipt = await client.getTransactionReceipt({ hash: params.txHash as Hex });
  if (receipt.status !== "success") throw new Error("The escrow lock transaction reverted");
  const latestBlock = await client.getBlockNumber();
  if (latestBlock - receipt.blockNumber + 1n < MIN_CONFIRMATIONS) {
    throw new Error("Escrow lock is awaiting Ethereum confirmations");
  }

  let openedEvent = false;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== config.address.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({
        abi: ORDERBOOK_ESCROW_ABI,
        eventName: "OrderOpened",
        data: log.data,
        topics: log.topics,
      });
      const args = decoded.args;
      if (
        args.orderId.toLowerCase() === orderKey.toLowerCase() &&
        args.maker.toLowerCase() === params.walletAddress.toLowerCase() &&
        Number(args.side) === (params.side === "buy" ? 0 : 1) &&
        args.baseToken.toLowerCase() === terms.baseAsset.address.toLowerCase() &&
        args.quoteToken.toLowerCase() === terms.quoteAsset.address.toLowerCase() &&
        args.baseAmount === terms.baseAmount &&
        args.escrowAmount === terms.escrowAmount &&
        args.limitPriceX18 === terms.limitPriceX18 &&
        Number(args.expiresAt) === params.expiresAt
      ) {
        openedEvent = true;
        break;
      }
    } catch {
      // Ignore unrelated logs in the same transaction.
    }
  }
  if (!openedEvent) throw new Error("The transaction does not contain the expected order escrow lock");

  const order = await client.readContract({
    address: config.address,
    abi: ORDERBOOK_ESCROW_ABI,
    functionName: "orders",
    args: [orderKey],
  });
  const [maker, , , , remainingBaseAmount, remainingEscrowAmount, , , , active] = order;
  if (
    maker.toLowerCase() !== params.walletAddress.toLowerCase() ||
    !active ||
    remainingBaseAmount !== terms.baseAmount ||
    remainingEscrowAmount !== terms.escrowAmount
  ) {
    throw new Error("The on-chain order is not active or its locked amount does not match");
  }

  return {
    orderKey,
    fundingRef: `evm-order:${CHAIN_ID}:${config.address}:${orderKey}:${params.txHash}`,
    escrowAddress: config.address,
  };
}

export async function verifyEvmOrderbookCancelTx(params: {
  escrowAddress: string;
  orderKey: `0x${string}`;
  walletAddress: string;
  txHash: string;
}): Promise<void> {
  if (!isAddress(params.escrowAddress) || !/^0x[0-9a-fA-F]{64}$/.test(params.orderKey) ||
      !/^0x[0-9a-fA-F]{40}$/.test(params.walletAddress) ||
      !/^0x[0-9a-fA-F]{64}$/.test(params.txHash)) {
    throw new Error("Invalid Ethereum order cancellation proof");
  }
  // E08: historical escrows are cancellation-only. They may prove a maker
  // refund here but can never enter matching (config resolves only the
  // current escrow). List them in EVM_ORDERBOOK_LEGACY_ESCROW_ADDRESSES.
  const configuredEscrow = getEscrowAddress();
  const legacyEntries = (process.env.EVM_ORDERBOOK_LEGACY_ESCROW_ADDRESSES ?? "")
    .split(",").map(v => v.trim()).filter(Boolean);
  // E08: a malformed legacy entry is an operator error — fail closed
  // instead of silently dropping it from the cancellation-only registry.
  if (legacyEntries.some(v => !isAddress(v))) {
    throw new Error("Legacy escrow registry contains a malformed address");
  }
  const legacyEscrows = legacyEntries;
  const approved = [configuredEscrow, ...legacyEscrows]
    .filter(Boolean).map(v => String(v).toLowerCase());
  if (!approved.includes(params.escrowAddress.toLowerCase())) {
    throw new Error("Cancellation contract does not match the configured Ethereum order escrow");
  }
  const client = publicClient();
  const receipt = await client.getTransactionReceipt({ hash: params.txHash as Hex });
  if (receipt.status !== "success") throw new Error("Order cancellation transaction reverted");
  const latestBlock = await client.getBlockNumber();
  if (latestBlock - receipt.blockNumber + 1n < MIN_CONFIRMATIONS) {
    throw new Error("Order cancellation is awaiting Ethereum confirmations");
  }
  const cancelled = receipt.logs.some((log) => {
    if (log.address.toLowerCase() !== params.escrowAddress.toLowerCase()) return false;
    try {
      const decoded = decodeEventLog({
        abi: ORDERBOOK_ESCROW_ABI,
        eventName: "OrderCancelled",
        data: log.data,
        topics: log.topics,
      });
      return decoded.args.orderId.toLowerCase() === params.orderKey.toLowerCase() &&
        decoded.args.maker.toLowerCase() === params.walletAddress.toLowerCase();
    } catch {
      return false;
    }
  });
  if (!cancelled) throw new Error("Transaction does not prove cancellation of this wallet's escrow order");
}

/**
 * Find a confirmed cancellation already recorded on Ethereum for an order.
 * This lets the API recover when the wallet completed the chain transaction
 * but the page closed before it could update the server-side order row.
 */
export async function findConfirmedEvmOrderbookCancellation(params: {
  escrowAddress: string;
  orderKey: Hex;
  walletAddress: string;
  lockTxHash: string;
}): Promise<{ txHash: Hex; refundAmount: bigint } | null> {
  if (
    !isAddress(params.escrowAddress) ||
    !/^0x[0-9a-fA-F]{64}$/.test(params.orderKey) ||
    !/^0x[0-9a-fA-F]{40}$/.test(params.walletAddress) ||
    !/^0x[0-9a-fA-F]{64}$/.test(params.lockTxHash)
  ) {
    throw new Error("Invalid Ethereum order cancellation lookup");
  }

  const cacheKey = `${params.escrowAddress.toLowerCase()}:${params.orderKey.toLowerCase()}:${params.walletAddress.toLowerCase()}:${params.lockTxHash.toLowerCase()}`;
  const cached = cancellationLookupCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < CANCELLATION_LOOKUP_TTL_MS) return cached.result;
  if (cached) cancellationLookupCache.delete(cacheKey);

  const client = publicClient();
  const lockReceipt = await client.getTransactionReceipt({ hash: params.lockTxHash as Hex });
  if (lockReceipt.status !== "success") throw new Error("Original Ethereum order lock is not confirmed");
  const currentOrder = await client.readContract({
    address: params.escrowAddress as Address,
    abi: ORDERBOOK_ESCROW_ABI,
    functionName: "orders",
    args: [params.orderKey],
  });
  if (currentOrder[0].toLowerCase() !== params.walletAddress.toLowerCase()) {
    throw new Error("Ethereum escrow order maker does not match the wallet");
  }
  if (currentOrder[9]) {
    cancellationLookupCache.set(cacheKey, { checkedAt: Date.now(), result: null });
    return null;
  }

  const latestBlock = await client.getBlockNumber();
  const cancellationScanBlocks = latestBlock - lockReceipt.blockNumber + 1n;
  if (cancellationScanBlocks > MAX_HISTORICAL_LOOKUP_BLOCKS) {
    throw new Error("Cancellation history exceeds the bounded RPC window; manual reconciliation is required.");
  }
  const makerTopic = encodeAbiParameters(parseAbiParameters("address"), [params.walletAddress as Address]);
  const logs: Array<{ blockNumber: string; transactionHash: Hex }> = [];
  // Some RPC providers cap eth_getLogs to a 10-block range on free plans.
  // Keep scans portable by querying small consecutive chunks.
  for (let fromBlock = lockReceipt.blockNumber; fromBlock <= latestBlock;) {
    const toBlock = fromBlock + 9n < latestBlock ? fromBlock + 9n : latestBlock;
    const chunk = await client.request({
      method: "eth_getLogs",
      params: [{
        address: params.escrowAddress,
        fromBlock: `0x${fromBlock.toString(16)}`,
        toBlock: `0x${toBlock.toString(16)}`,
        topics: [ORDER_CANCELLED_TOPIC, params.orderKey, makerTopic],
      }],
    } as any) as Array<{ blockNumber: string; transactionHash: Hex }>;
    logs.push(...chunk);
    fromBlock = toBlock + 1n;
  }

  for (const log of logs) {
    const blockNumber = BigInt(log.blockNumber);
    if (latestBlock - blockNumber + 1n < MIN_CONFIRMATIONS) continue;
    const receipt = await client.getTransactionReceipt({ hash: log.transactionHash });
    if (receipt.status !== "success") continue;
    for (const entry of receipt.logs) {
      if (entry.address.toLowerCase() !== params.escrowAddress.toLowerCase()) continue;
      try {
        const decoded = decodeEventLog({
          abi: ORDERBOOK_ESCROW_ABI,
          eventName: "OrderCancelled",
          data: entry.data,
          topics: entry.topics,
        });
        if (
          decoded.args.orderId.toLowerCase() === params.orderKey.toLowerCase() &&
          decoded.args.maker.toLowerCase() === params.walletAddress.toLowerCase()
        ) {
          const result = { txHash: log.transactionHash, refundAmount: decoded.args.refundAmount };
          cancellationLookupCache.set(cacheKey, { checkedAt: Date.now(), result });
          return result;
        }
      } catch {
        // Ignore unrelated events in the transaction receipt.
      }
    }
  }

  cancellationLookupCache.set(cacheKey, { checkedAt: Date.now(), result: null });
  return null;
}

/**
 * Recover active, confirmed orderbook escrows that were opened on Ethereum
 * but never saved in the API database.
 */
export async function findActiveEvmOrderbookOrders(
  walletAddress: string,
  knownLockTxHashes: string[] = [],
  requestedStartBlock?: bigint,
  knownOrderKeys: string[] = [],
): Promise<{
  orders: Array<{
    orderKey: Hex;
    lockTxHash: Hex;
    escrowAddress: Address;
    side: "buy" | "sell";
    baseToken: Address;
    quoteToken: Address;
    originalBaseAmountRaw: string;
    remainingBaseAmountRaw: string;
    limitPriceX18: string;
    expiresAt: number;
  }>;
  scannedThroughBlock: bigint | null;
  orphanedOrderKeys: Hex[];
}> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(walletAddress)) {
    throw new Error("A valid Ethereum wallet address is required");
  }
  const config = await getDeployedOrderbookEscrowConfig();
  const deploymentBlock = getDeploymentBlock();
  if (!config.available || deploymentBlock == null) {
    return { orders: [], scannedThroughBlock: null, orphanedOrderKeys: [] };
  }

  const client = publicClient();
  const latestBlock = await client.getBlockNumber();
  const recentScanFloor = latestBlock > 999n ? latestBlock - 999n : 0n;
  const defaultStartBlock = deploymentBlock > recentScanFloor ? deploymentBlock : recentScanFloor;
  const requestedOrDefaultStart = requestedStartBlock ?? defaultStartBlock;
  const scanFromBlock = deploymentBlock > requestedOrDefaultStart
    ? deploymentBlock
    : requestedOrDefaultStart;
  const scanToBlock = scanFromBlock + MAX_RECOVERY_LOG_SCAN_BLOCKS - 1n < latestBlock
    ? scanFromBlock + MAX_RECOVERY_LOG_SCAN_BLOCKS - 1n
    : latestBlock;
  const logsByTx = new Map<string, { blockNumber: string; transactionHash: Hex }>();
  for (const txHash of knownLockTxHashes) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) continue;
    let receipt;
    try {
      receipt = await client.getTransactionReceipt({ hash: txHash as Hex });
    } catch (error) {
      if (error instanceof TransactionReceiptNotFoundError) continue;
      throw error;
    }
    if (receipt.status !== "success") continue;
    const hasMatchingOrder = receipt.logs.some((entry) => {
      if (entry.address.toLowerCase() !== config.address.toLowerCase()) return false;
      try {
        const decoded = decodeEventLog({
          abi: ORDERBOOK_ESCROW_ABI,
          eventName: "OrderOpened",
          data: entry.data,
          topics: entry.topics,
        });
        return decoded.args.maker.toLowerCase() === walletAddress.toLowerCase();
      } catch {
        return false;
      }
    });
    if (hasMatchingOrder) {
      logsByTx.set(txHash.toLowerCase(), {
        blockNumber: receipt.blockNumber.toString(),
        transactionHash: txHash as Hex,
      });
    }
  }
  const makerTopic = encodeAbiParameters(parseAbiParameters("address"), [walletAddress as Address]);

  // Respect RPC plans that cap eth_getLogs at ten blocks per request.
  for (let fromBlock = scanFromBlock; fromBlock <= scanToBlock;) {
    const toBlock = fromBlock + 9n < scanToBlock ? fromBlock + 9n : scanToBlock;
    const chunk = await client.request({
      method: "eth_getLogs",
      params: [{
        address: config.address,
        fromBlock: `0x${fromBlock.toString(16)}`,
        toBlock: `0x${toBlock.toString(16)}`,
        topics: [ORDER_OPENED_TOPIC, null, makerTopic],
      }],
    } as any) as Array<{ blockNumber: string; transactionHash: Hex }>;
    for (const log of chunk) logsByTx.set(log.transactionHash.toLowerCase(), log);
    fromBlock = toBlock + 1n;
    if (fromBlock <= scanToBlock) await new Promise((resolve) => setTimeout(resolve, 75));
  }

  const recovered = new Map<string, {
    orderKey: Hex;
    lockTxHash: Hex;
    escrowAddress: Address;
    side: "buy" | "sell";
    baseToken: Address;
    quoteToken: Address;
    originalBaseAmountRaw: string;
    remainingBaseAmountRaw: string;
    limitPriceX18: string;
    expiresAt: number;
  }>();
  for (const log of logsByTx.values()) {
    const blockNumber = BigInt(log.blockNumber);
    if (latestBlock - blockNumber + 1n < MIN_CONFIRMATIONS) continue;
    const receipt = await client.getTransactionReceipt({ hash: log.transactionHash });
    if (receipt.status !== "success") continue;

    for (const entry of receipt.logs) {
      if (entry.address.toLowerCase() !== config.address.toLowerCase()) continue;
      let decoded;
      try {
        decoded = decodeEventLog({
          abi: ORDERBOOK_ESCROW_ABI,
          eventName: "OrderOpened",
          data: entry.data,
          topics: entry.topics,
        });
      } catch {
        // Ignore unrelated or malformed escrow logs.
        continue;
      }
      const args = decoded.args;
      if (args.maker.toLowerCase() !== walletAddress.toLowerCase()) continue;
      const order = await client.readContract({
        address: config.address,
        abi: ORDERBOOK_ESCROW_ABI,
        functionName: "orders",
        args: [args.orderId],
      });
      if (
        !order[9] ||
        order[0].toLowerCase() !== walletAddress.toLowerCase() ||
        order[1].toLowerCase() !== args.baseToken.toLowerCase() ||
        order[2].toLowerCase() !== args.quoteToken.toLowerCase() ||
        order[3] !== args.baseAmount ||
        order[6] !== args.limitPriceX18 ||
        order[7] !== args.expiresAt ||
        order[8] !== args.side
      ) continue;

      recovered.set(args.orderId.toLowerCase(), {
        orderKey: args.orderId,
        lockTxHash: log.transactionHash,
        escrowAddress: config.address,
        side: args.side === 0 ? "buy" : "sell",
        baseToken: args.baseToken,
        quoteToken: args.quoteToken,
        originalBaseAmountRaw: args.baseAmount.toString(),
        remainingBaseAmountRaw: order[4].toString(),
        limitPriceX18: args.limitPriceX18.toString(),
        expiresAt: Number(args.expiresAt),
      });
    }
  }
  const orphanedOrderKeys: Hex[] = [];
  for (const orderKey of knownOrderKeys) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(orderKey)) continue;
    const order = await client.readContract({
      address: config.address,
      abi: ORDERBOOK_ESCROW_ABI,
      functionName: "orders",
      args: [orderKey as Hex],
    });
    // An order removed by a reorganization has the zero-address maker in the
    // canonical mapping. A normally cancelled or filled order retains its maker.
    if (order[0].toLowerCase() !== walletAddress.toLowerCase()) {
      orphanedOrderKeys.push(orderKey as Hex);
    }
  }
  return {
    orders: [...recovered.values()],
    scannedThroughBlock: scanFromBlock <= latestBlock ? scanToBlock : null,
    orphanedOrderKeys,
  };
}

/**
 * One active-key selector for settlement, preflight and diagnostics.
 * Secrets are frequently pasted with a trailing newline; trim the dedicated
 * key and treat a blank value as unset. A generic wallet key is never an
 * implicit orderbook-relayer fallback.
 * Never log or return the selected value outside this module's signing path.
 */
export function selectActiveRelayerKey(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const primary = env.EVM_ORDERBOOK_RELAYER_KEY?.trim();
  return primary || undefined;
}

function getRelayerAccount() {
  const raw = selectActiveRelayerKey() || "";
  const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("EVM order settlement relayer is not configured");
  }
  return privateKeyToAccount(key);
}

/**
 * R30 T1: derived public relayer address(es) for relayer/trader
 * disjointness checks — the active relayer plus the staged rotation
 * relayer (_NEXT) when configured. Returns null when the active
 * relayer is missing/malformed or a configured staged key is
 * malformed, so callers fail closed instead of assuming separation.
 * Key material never leaves this module; only public addresses return.
 */
export function getOrderbookRelayerAddresses(
  env: NodeJS.ProcessEnv = process.env,
): string[] | null {
  const raws = [
    selectActiveRelayerKey(env),
    env.EVM_ORDERBOOK_RELAYER_KEY_NEXT?.trim() || undefined,
  ];
  if (!raws[0]) return null;
  const addresses: string[] = [];
  for (const raw of raws) {
    if (!raw) continue;
    const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
    let address: string;
    try {
      address = privateKeyToAccount(key).address;
    } catch {
      return null;
    }
    if (!addresses.some(existing => existing.toLowerCase() === address.toLowerCase())) {
      addresses.push(address);
    }
  }
  return addresses.length ? addresses : null;
}

type RelayerPreflightAccount = {
  configured: boolean;
  valid: boolean;
  address: Address | null;
  balanceWei: string | null;
  balanceEth: string | null;
  balanceAvailable: boolean;
};

async function inspectRelayerKey(rawValue: string | undefined, client: ReturnType<typeof publicClient>): Promise<RelayerPreflightAccount> {
  const raw = rawValue?.trim() ?? "";
  if (!raw) {
    return { configured: false, valid: false, address: null, balanceWei: null, balanceEth: null, balanceAvailable: false };
  }

  const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    return { configured: true, valid: false, address: null, balanceWei: null, balanceEth: null, balanceAvailable: false };
  }

  let address: Address;
  try {
    address = privateKeyToAccount(key).address;
  } catch {
    return { configured: true, valid: false, address: null, balanceWei: null, balanceEth: null, balanceAvailable: false };
  }

  try {
    const balance = await client.getBalance({ address });
    return {
      configured: true,
      valid: true,
      address,
      balanceWei: balance.toString(),
      balanceEth: formatEther(balance),
      balanceAvailable: true,
    };
  } catch {
    return {
      configured: true,
      valid: true,
      address,
      balanceWei: null,
      balanceEth: null,
      balanceAvailable: false,
    };
  }
}

/**
 * Read-only key readiness check. It is deliberately disabled outside the
 * published production process so a shared project secret is never used by
 * the development preview. It derives only public addresses and ETH balances.
 */
export async function getEvmOrderbookRelayerPreflight() {
  if (process.env.NODE_ENV !== "production") {
    return {
      status: "production_only" as const,
      active: null,
      staged: null,
      sameAddress: null,
      transactionSent: false as const,
    };
  }

  const client = publicClient();
  const [active, staged, deployed] = await Promise.all([
    inspectRelayerKey(selectActiveRelayerKey(), client),
    inspectRelayerKey(process.env.EVM_ORDERBOOK_RELAYER_KEY_NEXT, client),
    getDeployedOrderbookEscrowConfig(),
  ]);

  return {
    status: "checked" as const,
    active,
    staged,
    sameAddress: active.address && staged.address
      ? active.address.toLowerCase() === staged.address.toLowerCase()
      : null,
    relayerIsEscrowOwner: active.address && deployed.available
      ? active.address.toLowerCase() === deployed.owner.toLowerCase()
      : null,
    transactionSent: false as const,
  };
}

/**
 * Admin-only callers can inspect safe readiness flags without receiving key
 * material, public addresses, exact balances, or gas prices. Relayer-key
 * inspection remains production-only, matching the existing preflight policy.
 */
export async function getEvmOrderbookLockReadinessDiagnostic() {
  const matcherEnabled = process.env.EVM_ORDERBOOK_MATCHING_ENABLED === "true";
  const escrowEnabled = process.env.EVM_ORDERBOOK_ESCROW_ENABLED === "true";
  const escrowAddressConfigured = getEscrowAddress() !== null;
  const deploymentBlockConfigured = getDeploymentBlock() !== null;
  const [mainnetRpcVerified, deployedEscrow] = await Promise.all([
    verifyEthereumMainnetRpc(),
    getDeployedOrderbookEscrowConfig(),
  ]);

  let relayer: {
    status: "not_checked_in_non_production" | "checked";
    configured: boolean | null;
    keyValid: boolean | null;
    balanceReadable: boolean | null;
    gasPriceReadable: boolean | null;
    balanceMeetsMinimumGas: boolean | null;
    relayerDistinctFromOwner: boolean | null;
  } = {
    status: process.env.NODE_ENV === "production"
      ? "checked"
      : "not_checked_in_non_production",
    configured: null,
    keyValid: null,
    balanceReadable: null,
    gasPriceReadable: null,
    balanceMeetsMinimumGas: null,
    relayerDistinctFromOwner: null,
  };

  if (process.env.NODE_ENV === "production") {
    const client = publicClient();
    const [active, gasPriceResult] = await Promise.all([
      inspectRelayerKey(selectActiveRelayerKey(), client),
      client.getGasPrice().then(
        gasPrice => ({ readable: true as const, value: gasPrice }),
        () => ({ readable: false as const, value: null }),
      ),
    ]);
    relayer = {
      status: "checked",
      configured: active.configured,
      keyValid: active.valid,
      balanceReadable: active.balanceAvailable,
      gasPriceReadable: gasPriceResult.readable,
      relayerDistinctFromOwner: deployedEscrow.available && active.address
        ? active.address.toLowerCase() !== deployedEscrow.owner.toLowerCase()
        : null,
      balanceMeetsMinimumGas: hasOrderbookRelayerGasReserve(
        active.balanceWei,
        gasPriceResult.value,
      ),
    };
  }

  return {
    checkedAt: new Date().toISOString(),
    matcherEnabled,
    escrowEnabled,
    mainnetRpcVerified,
    escrowAddressConfigured,
    deploymentBlockConfigured,
    escrowInterfaceVerified: deployedEscrow.available,
    relayer,
    transactionSent: false as const,
  };
}

export interface SettlementPolicyContext {
  symbol: string;
  buyerAddress: string;
  sellerAddress: string;
  /** DB order ids of both legs; aggregate priors are re-read excluding them. */
  buyerOrderId: string;
  sellerOrderId: string;
  fillPrice: string;
  buyerPriorExecutedNotional: string;
  sellerPriorExecutedNotional: string;
  buyerAggregatePriorNotional: string;
  sellerAggregatePriorNotional: string;
  systemAggregatePriorNotional: string;
}

/** E01: revalidate full application policy at the signing boundary. */
function assertSettlementPolicy(params: {
  baseAmount: string | number;
  context?: SettlementPolicyContext;
}): void {
  const pilotOptions = { relayerAddresses: getOrderbookRelayerAddresses() };
  const pilot = spotPilotDecision(process.env, pilotOptions);
  if (!pilot.allowed) throw new Error(pilot.code ?? "Spot pilot is disabled");
  const ctx = params.context;
  if (!ctx) throw new Error("Settlement policy context is required");
  for (const walletAddress of [ctx.buyerAddress, ctx.sellerAddress]) {
    const limits = evaluateOrderLimits(
      { symbol: ctx.symbol, walletAddress, quantity: params.baseAmount, price: ctx.fillPrice },
      process.env,
      pilotOptions,
    );
    if (!limits.allowed) throw new Error(limits.code ?? "Settlement exceeds order limits");
  }
  const plan = planExecutionCappedFill({
    symbol: ctx.symbol,
    systemAggregatePriorNotional: ctx.systemAggregatePriorNotional,
    parties: [
      { walletAddress: ctx.buyerAddress, priorExecutedNotional: ctx.buyerPriorExecutedNotional, aggregatePriorNotional: ctx.buyerAggregatePriorNotional },
      { walletAddress: ctx.sellerAddress, priorExecutedNotional: ctx.sellerPriorExecutedNotional, aggregatePriorNotional: ctx.sellerAggregatePriorNotional },
    ],
    fillQuantity: params.baseAmount,
    fillPrice: ctx.fillPrice,
  }, process.env, pilotOptions);
  // The exact planned fill must fit; a capped (truncated) plan at the
  // signer means matcher and signer disagree — refuse, never re-price.
  if (!plan.allowed || plan.capped) {
    throw new Error(plan.code ?? "Settlement exceeds execution/aggregate caps");
  }
}

/**
 * ER-02 caps: re-read authoritative aggregate exposure inside the
 * serialized submission (route exposure lock + settlement lock held), so
 * supplied priors can never undercount recorded/in-flight fills.
 */
async function assertAuthoritativeAggregatePriors(ctx: SettlementPolicyContext): Promise<void> {
  const quoteAsset = ctx.symbol.split("/")[1] ?? "";
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(COALESCE(total, filled_quantity * price)) FILTER (WHERE LOWER(wallet_address) = LOWER($1)), 0)::text AS buyer,
       COALESCE(SUM(COALESCE(total, filled_quantity * price)) FILTER (WHERE LOWER(wallet_address) = LOWER($2)), 0)::text AS seller,
       COALESCE(SUM(COALESCE(total, filled_quantity * price)), 0)::text AS system,
               COUNT(*) FILTER (WHERE (total IS NULL AND ((filled_quantity > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending')) AND (filled_quantity > 0 OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))) AND LOWER(wallet_address) = LOWER($1))::text AS buyer_unknown,
               COUNT(*) FILTER (WHERE (total IS NULL AND ((filled_quantity > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending')) AND (filled_quantity > 0 OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))) AND LOWER(wallet_address) = LOWER($2))::text AS seller_unknown,
               COUNT(*) FILTER (WHERE (total IS NULL AND ((filled_quantity > 0 AND (side = 'sell' OR price IS NULL)) OR status IN ('processing', 'settlement_pending')) AND (filled_quantity > 0 OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))))::text AS system_unknown
     FROM orders
     WHERE (filled_quantity > 0
            OR (status IN ('processing', 'settlement_pending') AND id <> $4 AND id <> $5))
       AND UPPER(split_part(symbol, '/', 2)) = UPPER($3)`,
    [ctx.buyerAddress, ctx.sellerAddress, quoteAsset, ctx.buyerOrderId, ctx.sellerOrderId],
  );
  const row = rows[0];
  if (!row) throw new Error("Settlement aggregate exposure unavailable; failing closed");
  assertPriorsNotUndercounted(
    {
      buyer: ctx.buyerAggregatePriorNotional,
      seller: ctx.sellerAggregatePriorNotional,
      system: ctx.systemAggregatePriorNotional,
    },
    {
      buyer: Number(row.buyer_unknown) > 0 ? "unknown" : row.buyer,
      seller: Number(row.seller_unknown) > 0 ? "unknown" : row.seller,
      system: Number(row.system_unknown) > 0 ? "unknown" : row.system,
    },
  );
}

export async function settleEvmOrderFill(params: {
  settlementId: Hex;
  buyOrderKey: Hex;
  sellOrderKey: Hex;
  base: string;
  quote: string;
  baseAmount: string | number;
  grossQuoteAmount: string | number;
  context: SettlementPolicyContext;
}, retainProof: (txHash: Hex) => Promise<void>): Promise<{
  txHash: Hex; alreadySettled: boolean; feeAmount: string;
  evidenceState: string; wasRealBroadcast: boolean;
}> {
  // ER-R04: every throw carries truthful broadcast evidence so callers
  // never report a withheld/signed transaction as broadcast.
  let evidenceStage = "not_signed";
  let signedTxHash: Hex | undefined;
  const fail = (error: unknown): never => {
    const err = error instanceof Error ? error : new Error(String(error));
    const evidence = classifySettlementEvidence(evidenceStage);
    Object.assign(err, {
      settlementEvidenceState: evidence.evidenceState,
      wasRealBroadcast: evidence.wasRealBroadcast,
      settlementTxHash: signedTxHash,
    });
    throw err;
  };
  try {
  assertSettlementPolicy(params);
  const config = await getEvmOrderbookEscrowConfig();
  if (!config.available) throw new Error("Ethereum order escrow is not available");
  const baseAsset = assetDetails(params.base);
  const quoteAsset = assetDetails(params.quote);
  if (baseAsset.decimals !== 18 || quoteAsset.decimals !== 18) {
    throw new Error("Ethereum wallet order settlement currently supports 18-decimal tokens only");
  }
  const baseAmount = toUnits(params.baseAmount, baseAsset.decimals);
  const grossQuoteAmount = toUnits(params.grossQuoteAmount, quoteAsset.decimals, true);
  const client = publicClient();
  // E03: a used settlement ID is proof only for the exact fill parameters.
  const expectedFillHash = keccak256(encodeAbiParameters(
    parseAbiParameters("bytes32, bytes32, bytes32, uint256, uint256"),
    [params.settlementId, params.buyOrderKey, params.sellOrderKey, baseAmount, grossQuoteAmount],
  ));
  const existingFillHash = await client.readContract({
    address: config.address,
    abi: ORDERBOOK_ESCROW_ABI,
    functionName: "settledFillHashes",
    args: [params.settlementId],
  });
  if (existingFillHash !== ZERO_BYTES32) {
    if (existingFillHash.toLowerCase() !== expectedFillHash.toLowerCase()) {
      throw new Error("Settlement ID conflict: existing fill parameters differ");
    }
    const existing = await getConfirmedEvmOrderSettlement(params.settlementId);
    if (!existing ||
        existing.buyOrderKey.toLowerCase() !== params.buyOrderKey.toLowerCase() ||
        existing.sellOrderKey.toLowerCase() !== params.sellOrderKey.toLowerCase() ||
        existing.baseAmount !== formatUnits(baseAmount, 18) ||
        existing.grossQuoteAmount !== formatUnits(grossQuoteAmount, 18)) {
      throw new Error("Settlement is awaiting Ethereum confirmations");
    }
    evidenceStage = "confirmed"; signedTxHash = existing.txHash;
    await retainProof(existing.txHash);
    return { txHash: existing.txHash, alreadySettled: true, feeAmount: existing.feeAmount,
      evidenceState: "confirmed", wasRealBroadcast: true };
  }
  const account = getRelayerAccount();
  const wallet = createWalletClient({ account, chain: mainnet, transport: http(getEthRpcUrl(), { timeout: 8_000, retryCount: 0 }) });
  const txHash = await serializedSettlementSubmission(async () => {
    // ER-04: never allocate a nonce over an unknown prior submission.
    await assertRelayerNonceClear({
      relayerAddress: account.address,
      chainPendingNonce: () => client.getTransactionCount({ address: account.address, blockTag: "pending" }),
      // ER-R03: finality of the journalled hash itself — a mempool
      // sighting or advanced pending nonce never clears a row.
      txFinality: async (hash) => {
        try {
          const receipt = await client.getTransactionReceipt({ hash: hash as Hex });
          const latest = await client.getBlockNumber();
          if (latest < receipt.blockNumber + 2n) return "confirming" as const;
          return receipt.status === "success" ? "confirmed" as const : "reverted" as const;
        } catch {
          try { await client.getTransaction({ hash: hash as Hex }); return "mempool" as const; }
          catch { return "not_found" as const; }
        }
      },
    });
    // ER-02: bind policy context to actual on-chain makers/tokens/limits
    // and exact gross before signing; caps priors re-read authoritatively.
    const [buyOrder, sellOrder] = await Promise.all([
      client.readContract({ address: config.address, abi: ORDERBOOK_ESCROW_ABI, functionName: "orders", args: [params.buyOrderKey] }),
      client.readContract({ address: config.address, abi: ORDERBOOK_ESCROW_ABI, functionName: "orders", args: [params.sellOrderKey] }),
    ]);
    const toState = (o: readonly unknown[]) => ({
      maker: String(o[0]), baseToken: String(o[1]), quoteToken: String(o[2]),
      remainingBaseAmount: BigInt(o[4] as bigint), remainingEscrowAmount: BigInt(o[5] as bigint),
      limitPriceX18: BigInt(o[6] as bigint), expiresAt: Number(o[7]),
      side: Number(o[8]), active: Boolean(o[9]),
    });
    validateSettlementBinding({
      symbol: params.context.symbol, base: params.base, quote: params.quote,
      buyerAddress: params.context.buyerAddress, sellerAddress: params.context.sellerAddress,
      buyOrderKey: params.buyOrderKey, sellOrderKey: params.sellOrderKey,
      baseTokenAddress: baseAsset.address, quoteTokenAddress: quoteAsset.address,
      baseAmountRaw: baseAmount, grossQuoteAmountRaw: grossQuoteAmount,
      fillPriceRaw: toUnits(params.context.fillPrice, 18),
      buyOrder: toState(buyOrder), sellOrder: toState(sellOrder),
      nowSeconds: Math.floor(Date.now() / 1000),
    });
    await assertAuthoritativeAggregatePriors(params.context);
    const request = await wallet.prepareTransactionRequest({
      account, to: config.address,
      data: encodeFunctionData({
        abi: ORDERBOOK_ESCROW_ABI, functionName: "settle",
        args: [params.settlementId, params.buyOrderKey, params.sellOrderKey, baseAmount, grossQuoteAmount],
      }),
    });
    assertSettlementPolicy(params); // before signing
    const signed = await wallet.signTransaction(request);
    evidenceStage = "signed";
    const expectedHash = keccak256(signed);
    signedTxHash = expectedHash;
    if (request.nonce == null) throw new Error("Settlement nonce unavailable; refusing broadcast");
    // Durable journal before proof/broadcast: a lost send response leaves
    // an unknown outcome that blocks later nonce allocation (ER-04).
    await recordSignedSettlement({
      settlementId: params.settlementId, txHash: expectedHash,
      relayerAddress: account.address, nonce: request.nonce,
    });
    let sendInvoked = false;
    try {
      // ER-01: final policy/kill recheck AFTER proof persistence, with no
      // await between that check and invoking sendRawTransaction.
      const actualHash = await broadcastAfterProof({
        retainProof: () => retainProof(expectedHash),
        assertPolicy: () => assertSettlementPolicy(params),
        send: () => { sendInvoked = true; return wallet.sendRawTransaction({ serializedTransaction: signed }); },
      });
      if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) throw new Error("Unexpected settlement transaction hash");
    } catch (error) {
      // Proof/policy abort before send = deliberate withhold (ER-R04:
      // NOT a broadcast); its nonce is never silently reused. A send
      // error is unknown — the transaction may or may not be live.
      if (!sendInvoked) {
        evidenceStage = "withheld";
        await markSettlementSubmission(params.settlementId, "withheld").catch(() => undefined);
      } else {
        evidenceStage = "unknown";
      }
      throw error;
    }
    evidenceStage = "submitted";
    await markSettlementSubmission(params.settlementId, "submitted").catch(() => undefined);
    return expectedHash;
  });
  const receipt = await client.waitForTransactionReceipt({
    hash: txHash,
    confirmations: Number(MIN_CONFIRMATIONS),
    timeout: 180_000,
  });
  await markSettlementSubmission(
    params.settlementId, receipt.status === "success" ? "confirmed" : "reverted",
  ).catch(() => undefined);
  evidenceStage = receipt.status === "success" ? "confirmed" : "reverted";
  if (receipt.status !== "success") throw new Error("Atomic order settlement transaction reverted");
  const finalized = await getConfirmedEvmOrderSettlement(params.settlementId);
  if (!finalized) throw new Error("Ethereum settlement receipt is confirmed; indexed settlement event is pending");
  return {
    txHash: finalized.txHash,
    alreadySettled: finalized.txHash.toLowerCase() !== txHash.toLowerCase(),
    feeAmount: finalized.feeAmount,
    evidenceState: "confirmed", wasRealBroadcast: true,
  };
  } catch (error) {
    return fail(error);
  }
}

export async function getConfirmedEvmOrderSettlement(settlementId: Hex): Promise<{
  txHash: Hex;
  buyOrderKey: Hex;
  sellOrderKey: Hex;
  baseAmount: string;
  grossQuoteAmount: string;
  feeAmount: string;
} | null> {
  const config = await getDeployedOrderbookEscrowConfig();
  if (!config.available) return null;
  const client = publicClient();
  const settled = await client.readContract({
    address: config.address,
    abi: ORDERBOOK_ESCROW_ABI,
    functionName: "settledFills",
    args: [settlementId],
  });
  if (!settled) return null;
  const latestBlock = await client.getBlockNumber();
  const deploymentBlock = getDeploymentBlock()!;
  const historyFloor = latestBlock - deploymentBlock + 1n > MAX_HISTORICAL_LOOKUP_BLOCKS
    ? latestBlock - MAX_HISTORICAL_LOOKUP_BLOCKS + 1n
    : deploymentBlock;
  const logs: Array<{ transactionHash: Hex | null; data: Hex; topics: readonly Hex[] }> = [];
  // Search newest-first in bounded windows. Fresh settlement callbacks are
  // found quickly; older proofs are handled by the resumable settlement
  // discovery cursor rather than one deployment-to-head RPC request.
  for (let toBlock = latestBlock; toBlock >= historyFloor;) {
    const fromBlock = toBlock - historyFloor + 1n > MAX_RECOVERY_LOG_SCAN_BLOCKS
      ? toBlock - MAX_RECOVERY_LOG_SCAN_BLOCKS + 1n
      : historyFloor;
    const chunk = await client.getLogs({
      address: config.address,
      event: ORDER_SETTLED_EVENT,
      args: { settlementId },
      fromBlock,
      toBlock,
    });
    logs.push(...chunk);
    if (logs.length > 0 || fromBlock === historyFloor) break;
    toBlock = fromBlock - 1n;
  }
  const log = logs[0];
  if (!log?.transactionHash) return null;
  const receipt = await client.getTransactionReceipt({ hash: log.transactionHash });
  if (receipt.status !== "success" || latestBlock - receipt.blockNumber + 1n < MIN_CONFIRMATIONS) {
    return null;
  }
  const decoded = decodeEventLog({
    abi: ORDERBOOK_ESCROW_ABI,
    eventName: "OrderSettled",
    data: log.data,
    topics: [...log.topics] as [Hex, ...Hex[]],
  });
  return {
    txHash: log.transactionHash,
    buyOrderKey: decoded.args.buyOrderId,
    sellOrderKey: decoded.args.sellOrderId,
    baseAmount: formatUnits(decoded.args.baseAmount, 18),
    grossQuoteAmount: formatUnits(decoded.args.grossQuoteAmount, 18),
    feeAmount: formatUnits(decoded.args.feeAmount, 18),
  };
}

export async function getEvmSettlementTxStatus(txHash: Hex): Promise<"pending" | "confirmed" | "reverted"> {
  const client = publicClient();
  let receipt;
  try {
    receipt = await client.getTransactionReceipt({ hash: txHash });
  } catch {
    return "pending";
  }
  const latestBlock = await client.getBlockNumber();
  if (latestBlock - receipt.blockNumber + 1n < MIN_CONFIRMATIONS) return "pending";
  return receipt.status === "success" ? "confirmed" : "reverted";
}

/**
 * Maker-bound on-chain order ID, mirroring
 * OrahDEXOrderbookEscrow.deriveOrderId(maker, keccak256(nonce)).
 */
export function orderKeyFromNonce(nonce: string, maker: string, escrowAddress: string): Hex {
  return keccak256(encodeAbiParameters(
    [
      { type: "uint256" }, { type: "address" },
      { type: "address" }, { type: "bytes32" },
    ],
    [BigInt(CHAIN_ID), escrowAddress as Address, maker as Address, keccak256(toBytes(nonce))],
  ));
}

