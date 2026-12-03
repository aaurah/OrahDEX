import { randomUUID } from "node:crypto";
import { isLetsExchangeConfigured, leRequest } from "./lePriceCache.js";

export type UniversalProviderId =
  | "letsexchange"
  | "changenow"
  | "simpleswap"
  | "changelly"
  | "0x"
  | "1inch"
  | "jupiter"
  | "thorchain"
  | "lifi";

export interface CanonicalAsset {
  id: string;
  symbol: string;
  name: string;
  chainRef: string;
  decimals: number;
  displayNetwork: string;
  legacyNetworkAliases: string[];
  providerIds: Partial<Record<UniversalProviderId, string>>;
  providerNetworks?: Partial<Record<UniversalProviderId, string>>;
  tokenAddress?: string;
}

export interface ProviderQuote {
  quoteId: string;
  providerId: UniversalProviderId;
  providerName: string;
  fromAssetId: string;
  toAssetId: string;
  fromAmountAtomic: string;
  toAmountAtomic: string;
  minAmountAtomic: string | null;
  maxAmountAtomic: string | null;
  minBoundRoundedUp: boolean;
  maxBoundRoundedDown: boolean;
  quotedAt: string;
  expiresAt: string | null;
  providerQuoteId: string | null;
  executor: string | null;
  custody: "provider-custodied";
  feeDetails: null;
  feeDisclosure: string;
  provenance: string;
  executionReady: false;
  executionReason: string;
}

export interface QuoteFailure {
  providerId: UniversalProviderId;
  reason: string;
  sampleAmountAtomic?: string;
  minAmountAtomic?: string;
  maxAmountAtomic?: string;
}

type ProviderQuoteResult =
  | { quote: ProviderQuote; failure?: never }
  | { quote?: null; failure: QuoteFailure };

export const CANONICAL_ASSETS: CanonicalAsset[] = [
  {
    id: "bip122:000000000019d6689c085ae165831e93/slip44:0",
    symbol: "BTC",
    name: "Bitcoin",
    chainRef: "bip122:000000000019d6689c085ae165831e93",
    decimals: 8,
    displayNetwork: "Bitcoin",
    legacyNetworkAliases: ["BTC"],
    providerIds: { changenow: "btc.btc", simpleswap: "btc", letsexchange: "BTC" },
    providerNetworks: { simpleswap: "btc", letsexchange: "BTC" },
  },
  {
    id: "bsv:mainnet/native",
    symbol: "BSV",
    name: "Bitcoin SV",
    chainRef: "bsv:mainnet",
    decimals: 8,
    displayNetwork: "BSV Mainnet",
    legacyNetworkAliases: ["BSV"],
    providerIds: { changenow: "bsv.bsv", simpleswap: "bsv", letsexchange: "BSV" },
    providerNetworks: { simpleswap: "bsv", letsexchange: "BSV" },
  },
  {
    id: "eip155:1/slip44:60",
    symbol: "ETH",
    name: "Ether",
    chainRef: "eip155:1",
    decimals: 18,
    displayNetwork: "Ethereum",
    legacyNetworkAliases: ["ETH", "ERC20"],
    providerIds: { changenow: "eth.eth", simpleswap: "eth", letsexchange: "ETH" },
    providerNetworks: { simpleswap: "eth", letsexchange: "ETH" },
  },
  {
    id: "eip155:1/erc20:0xdac17f958d2ee523a2206206994597c13d831ec7",
    symbol: "USDT",
    name: "Tether USD (Ethereum)",
    chainRef: "eip155:1",
    decimals: 6,
    displayNetwork: "Ethereum ERC-20",
    legacyNetworkAliases: ["ERC20", "ETH"],
    providerIds: { changenow: "usdt.eth", simpleswap: "usdt", letsexchange: "USDT" },
    providerNetworks: { simpleswap: "eth", letsexchange: "ERC20" },
    tokenAddress: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  },
  {
    id: "eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    symbol: "USDC",
    name: "USD Coin (Ethereum)",
    chainRef: "eip155:1",
    decimals: 6,
    displayNetwork: "Ethereum ERC-20",
    legacyNetworkAliases: ["ERC20", "ETH"],
    providerIds: { changenow: "usdc.eth", simpleswap: "usdc", letsexchange: "USDC" },
    providerNetworks: { simpleswap: "eth", letsexchange: "ERC20" },
    tokenAddress: "0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  },
  {
    id: "eip155:56/erc20:0x55d398326f99059ff775485246999027b3197955",
    symbol: "USDT",
    name: "Tether USD (BNB Smart Chain)",
    chainRef: "eip155:56",
    decimals: 18,
    displayNetwork: "BNB Smart Chain BEP-20",
    legacyNetworkAliases: ["BEP20", "BSC"],
    providerIds: { changenow: "usdt.bsc" },
    tokenAddress: "0x55d398326f99059ff775485246999027b3197955",
  },
  {
    id: "eip155:137/erc20:0xc2132d05d31c914a87c6611c10748aeb04b58e8f",
    symbol: "USDT",
    name: "Tether USD (Polygon)",
    chainRef: "eip155:137",
    decimals: 6,
    displayNetwork: "Polygon PoS",
    legacyNetworkAliases: ["MATIC", "POLYGON"],
    providerIds: { changenow: "usdt.matic" },
    tokenAddress: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
  },
  {
    id: "eip155:42161/erc20:0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",
    symbol: "USDT",
    name: "Tether USD (Arbitrum One)",
    chainRef: "eip155:42161",
    decimals: 6,
    displayNetwork: "Arbitrum One",
    legacyNetworkAliases: ["ARBITRUM", "ARB"],
    providerIds: { changenow: "usdt.arbitrum" },
    tokenAddress: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
  },
  {
    id: "eip155:8453/slip44:60",
    symbol: "ETH",
    name: "Ether (Base)",
    chainRef: "eip155:8453",
    decimals: 18,
    displayNetwork: "Base",
    legacyNetworkAliases: ["BASE"],
    providerIds: { changenow: "eth.base" },
  },
  {
    id: "eip155:42161/slip44:60",
    symbol: "ETH",
    name: "Ether (Arbitrum One)",
    chainRef: "eip155:42161",
    decimals: 18,
    displayNetwork: "Arbitrum One",
    legacyNetworkAliases: ["ARBITRUM", "ARB"],
    providerIds: { changenow: "eth.arbitrum" },
  },
  {
    id: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    symbol: "USDC",
    name: "USD Coin (Base)",
    chainRef: "eip155:8453",
    decimals: 6,
    displayNetwork: "Base",
    legacyNetworkAliases: ["BASE"],
    providerIds: { changenow: "usdc.base" },
    tokenAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  },
  {
    id: "eip155:137/erc20:0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
    symbol: "USDC",
    name: "USD Coin (Polygon)",
    chainRef: "eip155:137",
    decimals: 6,
    displayNetwork: "Polygon PoS",
    legacyNetworkAliases: ["MATIC", "POLYGON"],
    providerIds: { changenow: "usdc.matic" },
    tokenAddress: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
  },
  {
    id: "eip155:42161/erc20:0xaf88d065e77c8cc2239327c5edb3a432268e5831",
    symbol: "USDC",
    name: "USD Coin (Arbitrum One)",
    chainRef: "eip155:42161",
    decimals: 6,
    displayNetwork: "Arbitrum One",
    legacyNetworkAliases: ["ARBITRUM", "ARB"],
    providerIds: { changenow: "usdc.arbitrum" },
    tokenAddress: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  },
  {
    id: "eip155:56/slip44:714",
    symbol: "BNB",
    name: "BNB",
    chainRef: "eip155:56",
    decimals: 18,
    displayNetwork: "BNB Smart Chain",
    legacyNetworkAliases: ["BEP20", "BSC"],
    providerIds: { changenow: "bnb.bsc", simpleswap: "bnb", letsexchange: "BNB" },
    providerNetworks: { simpleswap: "bsc", letsexchange: "BEP20" },
  },
  {
    id: "solana:mainnet-beta/slip44:501",
    symbol: "SOL",
    name: "Solana",
    chainRef: "solana:mainnet-beta",
    decimals: 9,
    displayNetwork: "Solana",
    legacyNetworkAliases: ["SOL", "SOLANA"],
    providerIds: { changenow: "sol.sol", simpleswap: "sol", letsexchange: "SOL" },
    providerNetworks: { simpleswap: "sol", letsexchange: "SOL" },
  },
  {
    id: "solana:mainnet-beta/spl:Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    symbol: "USDT",
    name: "Tether USD (Solana)",
    chainRef: "solana:mainnet-beta",
    decimals: 6,
    displayNetwork: "Solana SPL",
    legacyNetworkAliases: ["SOL", "SOLANA"],
    providerIds: { changenow: "usdt.sol" },
    tokenAddress: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },
  {
    id: "solana:mainnet-beta/spl:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    symbol: "USDC",
    name: "USD Coin (Solana)",
    chainRef: "solana:mainnet-beta",
    decimals: 6,
    displayNetwork: "Solana SPL",
    legacyNetworkAliases: ["SOL", "SOLANA"],
    providerIds: { changenow: "usdc.sol" },
    tokenAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  },
  {
    id: "tron:mainnet/slip44:195",
    symbol: "TRX",
    name: "TRON",
    chainRef: "tron:mainnet",
    decimals: 6,
    displayNetwork: "TRON",
    legacyNetworkAliases: ["TRX", "TRON", "TRC20"],
    providerIds: { changenow: "trx.trx", simpleswap: "trx", letsexchange: "TRX" },
    providerNetworks: { simpleswap: "trx", letsexchange: "TRC20" },
  },
  {
    id: "tron:mainnet/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    symbol: "USDT",
    name: "Tether USD (TRON)",
    chainRef: "tron:mainnet",
    decimals: 6,
    displayNetwork: "TRON TRC-20",
    legacyNetworkAliases: ["TRC20", "TRON"],
    providerIds: { changenow: "usdt.trx", simpleswap: "usdt", letsexchange: "USDT" },
    providerNetworks: { simpleswap: "trx", letsexchange: "TRC20" },
    tokenAddress: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
  },
];

const ASSET_BY_ID = new Map(CANONICAL_ASSETS.map((asset) => [asset.id, asset]));

const PROVIDER_NAMES: Record<UniversalProviderId, string> = {
  letsexchange: "LetsExchange",
  changenow: "ChangeNOW",
  simpleswap: "SimpleSwap",
  changelly: "Changelly",
  "0x": "0x",
  "1inch": "1inch",
  jupiter: "Jupiter",
  thorchain: "THORChain",
  lifi: "LI.FI",
};

function hasCredential(...keys: string[]): boolean {
  return keys.every((key) => Boolean(process.env[key]?.trim()));
}

export async function getUniversalProviderRegistry() {
  const changellyReady = hasCredential("CHANGELLY_API_KEY", "CHANGELLY_PRIVATE_KEY");
  const zeroXReady = hasCredential("ZEROX_API_KEY");
  const oneInchReady = hasCredential("ONEINCH_API_KEY");
  const jupiterReady = hasCredential("JUPITER_API_KEY");
  const simpleSwapReady = hasCredential("SIMPLESWAP_API_KEY");
  const letsExchangeReady = await isLetsExchangeConfigured();

  const rows: Array<{
    id: UniversalProviderId;
    name: string;
    quoteStatus: "available" | "credential_required" | "not_verified";
    executionStatus: "disabled";
    reason: string;
  }> = [
    {
      id: "changenow",
      name: PROVIDER_NAMES.changenow,
      quoteStatus: "available",
      executionStatus: "disabled",
      reason: "Read-only quote API verified. Order creation, wallet authorization, and recovery are not enabled in this engine.",
    },
    {
      id: "simpleswap",
      name: PROVIDER_NAMES.simpleswap,
      quoteStatus: simpleSwapReady ? "available" : "credential_required",
      executionStatus: "disabled",
      reason: simpleSwapReady
        ? "API credential is configured; each quote request must still pass live catalog, network, contract, and precision checks. Execution remains disabled."
        : "SimpleSwap v3 requires its server-side API key.",
    },
    {
      id: "letsexchange",
      name: PROVIDER_NAMES.letsexchange,
      quoteStatus: letsExchangeReady ? "available" : "credential_required",
      executionStatus: "disabled",
      reason: letsExchangeReady
        ? "Server-side API credential is configured; each quote request must still pass live catalog and network checks. Execution remains disabled."
        : "LetsExchange quotes require its server-side API credential.",
    },
    {
      id: "changelly",
      name: PROVIDER_NAMES.changelly,
      quoteStatus: changellyReady ? "not_verified" : "credential_required",
      executionStatus: "disabled",
      reason: changellyReady
        ? "Credentials exist, but the network-specific quote adapter has not been verified."
        : "Required Changelly credentials are not configured.",
    },
    {
      id: "0x",
      name: PROVIDER_NAMES["0x"],
      quoteStatus: zeroXReady ? "not_verified" : "credential_required",
      executionStatus: "disabled",
      reason: zeroXReady
        ? "Credential exists, but canonical token and chain adapter verification is incomplete."
        : "A 0x API key is required for quote requests.",
    },
    {
      id: "1inch",
      name: PROVIDER_NAMES["1inch"],
      quoteStatus: oneInchReady ? "not_verified" : "credential_required",
      executionStatus: "disabled",
      reason: oneInchReady
        ? "Credential exists, but canonical token and chain adapter verification is incomplete."
        : "A 1inch API key is required for quote requests.",
    },
    {
      id: "jupiter",
      name: PROVIDER_NAMES.jupiter,
      quoteStatus: jupiterReady ? "not_verified" : "credential_required",
      executionStatus: "disabled",
      reason: jupiterReady
        ? "Credential exists, but canonical mint and execution validation is incomplete."
        : "A Jupiter API key is required for quote requests.",
    },
    {
      id: "thorchain",
      name: PROVIDER_NAMES.thorchain,
      quoteStatus: "not_verified",
      executionStatus: "disabled",
      reason: "Pool, memo, inbound-vault, confirmation, and refund paths are not yet verified by this engine.",
    },
    {
      id: "lifi",
      name: PROVIDER_NAMES.lifi,
      quoteStatus: "not_verified",
      executionStatus: "disabled",
      reason: "The legacy adapter's token and amount mappings are not used here; exact chain/token verification is required first.",
    },
  ];

  return rows;
}

export function decimalToAtomic(value: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) {
    throw new Error("Unsupported asset precision");
  }
  const input = value.trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(input);
  if (!match) throw new Error("Amount must be a plain positive decimal string");
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw new Error("Amount exceeds the asset's decimal precision");
  const atomic = BigInt(match[1]) * 10n ** BigInt(decimals)
    + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
  if (atomic <= 0n) throw new Error("Amount must be greater than zero");
  return atomic.toString();
}

export function atomicToDecimal(value: string, decimals: number): string {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isInteger(decimals) || decimals < 0 || decimals > 30) {
    throw new Error("Invalid atomic amount");
  }
  const amount = BigInt(value);
  const scale = 10n ** BigInt(decimals);
  const whole = (amount / scale).toString();
  const fraction = (amount % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function providerDecimalToAtomic(value: unknown, decimals: number): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  try {
    return decimalToAtomic(String(value), decimals);
  } catch {
    return null;
  }
}

function safeJson(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, any>;
}

async function fetchJson(
  url: string,
  init: RequestInit = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; ok: boolean; data: unknown }> {
  const response = await fetchImpl(url, {
    ...init,
    headers: { accept: "application/json", ...init.headers },
    signal: AbortSignal.timeout(8_000),
  });
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`Provider request returned HTTP ${response.status}`);
  }
  const text = await response.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) : null; }
  catch { data = null; }
  return { status: response.status, ok: response.ok, data };
}

interface GateState {
  queue: Promise<void>;
  lastStartedAt: number;
  failures: number;
  openedUntil: number;
}

const providerGates = new Map<UniversalProviderId, GateState>();

function gateFor(providerId: UniversalProviderId): GateState {
  let state = providerGates.get(providerId);
  if (!state) {
    state = { queue: Promise.resolve(), lastStartedAt: 0, failures: 0, openedUntil: 0 };
    providerGates.set(providerId, state);
  }
  return state;
}

async function runProviderRequest<T>(
  providerId: UniversalProviderId,
  operation: () => Promise<T>,
): Promise<T> {
  const state = gateFor(providerId);
  let release!: () => void;
  const previous = state.queue;
  state.queue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    const now = Date.now();
    if (state.openedUntil > now) throw new Error("Provider circuit is temporarily open");
    const minGapMs = providerId === "simpleswap" ? 1_500 : 1_000;
    const waitMs = Math.max(0, state.lastStartedAt + minGapMs - now);
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    state.lastStartedAt = Date.now();
    try {
      const result = await operation();
      state.failures = 0;
      return result;
    } catch (error) {
      state.failures += 1;
      if (state.failures >= 3) {
        state.openedUntil = Date.now() + 30_000;
        state.failures = 0;
      }
      throw error;
    }
  } finally {
    release();
  }
}

export function providerBoundToAtomic(
  value: unknown,
  decimals: number,
  direction: "min" | "max",
): { atomic: string | null; adjusted: boolean } {
  if (value == null) return { atomic: null, adjusted: false };
  if (typeof value !== "string" && typeof value !== "number") return { atomic: null, adjusted: false };
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(String(value));
  if (!match) return { atomic: null, adjusted: false };
  const fraction = match[2] ?? "";
  const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
  let atomic = BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt(kept || "0");
  const discarded = fraction.slice(decimals);
  const adjusted = /[1-9]/.test(discarded);
  if (adjusted && direction === "min") atomic += 1n;
  return { atomic: atomic.toString(), adjusted };
}

function assetFor(id: string): CanonicalAsset | null {
  return ASSET_BY_ID.get(id) ?? null;
}

function providerNetwork(asset: CanonicalAsset, id: UniversalProviderId): string | null {
  return asset.providerNetworks?.[id] ?? null;
}

function quoteRecord(args: {
  providerId: UniversalProviderId;
  fromAsset: CanonicalAsset;
  toAsset: CanonicalAsset;
  fromAmountAtomic: string;
  toAmount: unknown;
  minAmount?: unknown;
  maxAmount?: unknown;
  expiresAt?: unknown;
  providerQuoteId?: unknown;
  executor?: unknown;
  provenance: string;
}): ProviderQuote | null {
  const toAmountAtomic = providerDecimalToAtomic(args.toAmount, args.toAsset.decimals);
  if (!toAmountAtomic || toAmountAtomic === "0") return null;
  const minBound = providerBoundToAtomic(args.minAmount, args.fromAsset.decimals, "min");
  const maxBound = providerBoundToAtomic(args.maxAmount, args.fromAsset.decimals, "max");
  if ((args.minAmount != null && !minBound.atomic) || (args.maxAmount != null && !maxBound.atomic)) return null;
  const expiresAt = typeof args.expiresAt === "string" && Number.isFinite(Date.parse(args.expiresAt))
    ? new Date(args.expiresAt).toISOString()
    : null;
  return {
    quoteId: randomUUID(),
    providerId: args.providerId,
    providerName: PROVIDER_NAMES[args.providerId],
    fromAssetId: args.fromAsset.id,
    toAssetId: args.toAsset.id,
    fromAmountAtomic: args.fromAmountAtomic,
    toAmountAtomic,
    minAmountAtomic: minBound.atomic,
    maxAmountAtomic: maxBound.atomic,
    minBoundRoundedUp: minBound.adjusted,
    maxBoundRoundedDown: maxBound.adjusted,
    quotedAt: new Date().toISOString(),
    expiresAt,
    providerQuoteId: typeof args.providerQuoteId === "string" ? args.providerQuoteId : null,
    executor: typeof args.executor === "string" ? args.executor : null,
    custody: "provider-custodied",
    feeDetails: null,
    feeDisclosure: "The provider response does not itemize all fees or network costs. No fee amount is estimated here.",
    provenance: args.provenance,
    executionReady: false,
    executionReason: "Execution is disabled until wallet authorization, provider order creation, settlement, status, refund, and recovery are verified for this exact route.",
  };
}

function quoteRangeFailure(quote: ProviderQuote): QuoteFailure | null {
  if (quote.minAmountAtomic && BigInt(quote.fromAmountAtomic) < BigInt(quote.minAmountAtomic)) {
    return {
      providerId: quote.providerId,
      reason: "Requested sample is below the provider's minimum for this exact network pair.",
      minAmountAtomic: quote.minAmountAtomic,
      ...(quote.maxAmountAtomic ? { maxAmountAtomic: quote.maxAmountAtomic } : {}),
    };
  }
  if (quote.maxAmountAtomic && BigInt(quote.fromAmountAtomic) > BigInt(quote.maxAmountAtomic)) {
    return {
      providerId: quote.providerId,
      reason: "Requested sample is above the provider's maximum for this exact network pair.",
      ...(quote.minAmountAtomic ? { minAmountAtomic: quote.minAmountAtomic } : {}),
      maxAmountAtomic: quote.maxAmountAtomic,
    };
  }
  return null;
}

function changeNowAssetId(asset: CanonicalAsset): string | null {
  return asset.providerIds.changenow ?? null;
}

async function quoteChangeNOW(
  fromAsset: CanonicalAsset,
  toAsset: CanonicalAsset,
  fromAmountAtomic: string,
  fetchImpl: typeof fetch,
): Promise<ProviderQuoteResult> {
  const fromId = changeNowAssetId(fromAsset);
  const toId = changeNowAssetId(toAsset);
  if (!fromId || !toId) return { failure: { providerId: "changenow", reason: "This exact asset/network is not mapped for ChangeNOW." } };
  const [fromDetail, toDetail] = await Promise.all([
    fetchJson(`https://vip-api.changenow.io/v1/assets/${encodeURIComponent(fromId)}`, {}, fetchImpl),
    fetchJson(`https://vip-api.changenow.io/v1/assets/${encodeURIComponent(toId)}`, {}, fetchImpl),
  ]);
  const from = safeJson(fromDetail.data);
  const to = safeJson(toDetail.data);
  const detailMatchesAsset = (asset: CanonicalAsset, expectedId: string, detail: Record<string, any>) => {
    if (detail.asset !== expectedId || Number(detail.decimals) !== asset.decimals) return false;
    if (detail.network !== expectedId.split(".")[1]) return false;
    if (!asset.tokenAddress) return true;
    const providerContract = String(detail.token_contract ?? "");
    return asset.chainRef.startsWith("eip155:")
      ? providerContract.toLowerCase() === asset.tokenAddress.toLowerCase()
      : providerContract === asset.tokenAddress;
  };
  if (!fromDetail.ok || !toDetail.ok
    || !detailMatchesAsset(fromAsset, fromId, from)
    || !detailMatchesAsset(toAsset, toId, to)) {
    return { failure: { providerId: "changenow", reason: "The provider catalog did not confirm both exact network-specific assets." } };
  }
  const [fromCurrency, fromNetwork] = fromId.split(".");
  const [toCurrency, toNetwork] = toId.split(".");
  if (!fromCurrency || !fromNetwork || !toCurrency || !toNetwork) {
    return { failure: { providerId: "changenow", reason: "Provider asset identity is malformed." } };
  }
  const amount = atomicToDecimal(fromAmountAtomic, fromAsset.decimals);
  const url = new URL("https://vip-api.changenow.io/v3/exchange/estimate");
  for (const [key, value] of Object.entries({
    fromCurrency, fromNetwork, toCurrency, toNetwork,
    fromAmount: amount, flow: "standard", type: "direct",
  })) url.searchParams.set(key, value);
  const response = await fetchJson(url.toString(), {}, fetchImpl);
  const outer = safeJson(response.data);
  if (!response.ok) {
    const amountError = safeJson(safeJson(outer.errors).fromAmount);
    const minAmountAtomic = providerBoundToAtomic(amountError.min, fromAsset.decimals, "min").atomic;
    return {
      failure: {
        providerId: "changenow",
        reason: response.status === 400 && amountError.code === "AMOUNT_OUT_OF_RANGE"
          ? "Amount is outside the provider's current range."
          : `ChangeNOW quote request failed (HTTP ${response.status}).`,
        ...(minAmountAtomic ? { minAmountAtomic } : {}),
      },
    };
  }
  const quote = safeJson(outer.quote);
  const quotedInput = providerDecimalToAtomic(quote.fromAmount, fromAsset.decimals);
  if (quotedInput !== fromAmountAtomic) {
    return { failure: { providerId: "changenow", reason: "Provider quote amount did not match the requested atomic amount." } };
  }
  const record = quoteRecord({
    providerId: "changenow",
    fromAsset, toAsset, fromAmountAtomic,
    toAmount: quote.toAmount,
    minAmount: quote.minAmount,
    maxAmount: quote.maxAmount,
    expiresAt: quote.validUntil,
    providerQuoteId: quote.quoteId,
    executor: quote.provider,
    provenance: "https://vip-api.changenow.io/v3/exchange/estimate",
  });
  if (!record) {
    return { failure: { providerId: "changenow", reason: "Provider output or bounds do not match exact token precision." } };
  }
  const rangeFailure = quoteRangeFailure(record);
  return rangeFailure ? { failure: rangeFailure } : { quote: record };
}

function listFromResponse(data: unknown): Array<Record<string, any>> {
  if (Array.isArray(data)) return data.map(safeJson);
  const body = safeJson(data);
  for (const key of ["currencies", "result", "data", "items"]) {
    if (Array.isArray(body[key])) return body[key].map(safeJson);
  }
  return [];
}

async function quoteSimpleSwap(
  fromAsset: CanonicalAsset,
  toAsset: CanonicalAsset,
  fromAmountAtomic: string,
  fetchImpl: typeof fetch,
): Promise<ProviderQuoteResult> {
  const apiKey = process.env.SIMPLESWAP_API_KEY?.trim();
  if (!apiKey) return { failure: { providerId: "simpleswap", reason: "SimpleSwap v3 API key is not configured." } };
  const fromTicker = fromAsset.providerIds.simpleswap;
  const toTicker = toAsset.providerIds.simpleswap;
  const fromNetwork = providerNetwork(fromAsset, "simpleswap");
  const toNetwork = providerNetwork(toAsset, "simpleswap");
  if (!fromTicker || !toTicker || !fromNetwork || !toNetwork) {
    return { failure: { providerId: "simpleswap", reason: "This exact asset/network is not mapped for SimpleSwap." } };
  }
  const headers = { "x-api-key": apiKey };
  const currencyResponse = await fetchJson(
    "https://api.simpleswap.io/v3/currencies",
    { headers },
    fetchImpl,
  );
  const currencies = listFromResponse(currencyResponse.data);
  const matchesCurrency = (asset: CanonicalAsset, ticker: string, network: string) => currencies.some((currency) => {
    if (String(currency.ticker ?? "").toLowerCase() !== ticker.toLowerCase()
      || String(currency.network ?? "").toLowerCase() !== network.toLowerCase()
      || currency.enabled !== true
      || Number(currency.precision) !== asset.decimals) return false;
    if (!asset.tokenAddress) return true;
    const providerContract = String(currency.contractAddress ?? "");
    return asset.chainRef.startsWith("eip155:")
      ? providerContract.toLowerCase() === asset.tokenAddress.toLowerCase()
      : providerContract === asset.tokenAddress;
  });
  if (!currencyResponse.ok || !currencies.length
    || !matchesCurrency(fromAsset, fromTicker, fromNetwork)
    || !matchesCurrency(toAsset, toTicker, toNetwork)) {
    return { failure: { providerId: "simpleswap", reason: "SimpleSwap did not confirm both exact ticker/network pairs in its live catalog." } };
  }
  const params = new URLSearchParams({
    tickerFrom: fromTicker,
    networkFrom: fromNetwork,
    tickerTo: toTicker,
    networkTo: toNetwork,
  });
  const rangeResponse = await fetchJson(
    `https://api.simpleswap.io/v3/ranges?${params}`,
    { headers },
    fetchImpl,
  );
  const range = safeJson(safeJson(rangeResponse.data).result ?? rangeResponse.data);
  if (!rangeResponse.ok) {
    return { failure: { providerId: "simpleswap", reason: `SimpleSwap range request failed (HTTP ${rangeResponse.status}).` } };
  }
  const minAtomic = providerBoundToAtomic(range.min, fromAsset.decimals, "min").atomic;
  const maxAtomic = providerBoundToAtomic(range.max, fromAsset.decimals, "max").atomic;
  if ((minAtomic && BigInt(fromAmountAtomic) < BigInt(minAtomic)) || (maxAtomic && BigInt(fromAmountAtomic) > BigInt(maxAtomic))) {
    return {
      failure: {
        providerId: "simpleswap",
        reason: "Amount is outside SimpleSwap's current network-specific range.",
        ...(minAtomic ? { minAmountAtomic: minAtomic } : {}),
        ...(maxAtomic ? { maxAmountAtomic: maxAtomic } : {}),
      },
    };
  }
  const estimateParams = new URLSearchParams({
    tickerFrom: fromTicker,
    networkFrom: fromNetwork,
    tickerTo: toTicker,
    networkTo: toNetwork,
    amount: atomicToDecimal(fromAmountAtomic, fromAsset.decimals),
    fixed: "false",
  });
  const estimateResponse = await fetchJson(
    `https://api.simpleswap.io/v3/estimates?${estimateParams}`,
    { headers },
    fetchImpl,
  );
  const estimate = safeJson(safeJson(estimateResponse.data).result ?? estimateResponse.data);
  if (!estimateResponse.ok) {
    return { failure: { providerId: "simpleswap", reason: `SimpleSwap estimate failed (HTTP ${estimateResponse.status}).` } };
  }
  const record = quoteRecord({
    providerId: "simpleswap",
    fromAsset, toAsset, fromAmountAtomic,
    toAmount: estimate.estimatedAmount,
    minAmount: range.min,
    maxAmount: range.max,
    expiresAt: estimate.validUntil,
    providerQuoteId: estimate.rateId,
    provenance: "https://api.simpleswap.io/v3/estimates",
  });
  if (!record) {
    return { failure: { providerId: "simpleswap", reason: "SimpleSwap output or bounds do not match exact token precision." } };
  }
  const rangeFailure = quoteRangeFailure(record);
  return rangeFailure ? { failure: rangeFailure } : { quote: record };
}

function liveLetsExchangeNetwork(
  catalog: unknown,
  asset: CanonicalAsset,
): string | null {
  const expectedCoin = asset.providerIds.letsexchange;
  const expectedNetwork = providerNetwork(asset, "letsexchange");
  if (!expectedCoin || !expectedNetwork || !Array.isArray(catalog)) return null;
  const coin = catalog.map(safeJson).find((item) =>
    String(item.code ?? item.ticker ?? item.symbol ?? "").toUpperCase() === expectedCoin.toUpperCase()
  );
  const networks = Array.isArray(coin?.networks) ? coin.networks.map(safeJson) : [];
  const matching = networks.find((network) =>
    String(network.code ?? "").toUpperCase() === expectedNetwork.toUpperCase()
    && network.is_active !== 0
    && network.is_active !== false
  );
  return matching ? String(matching.code) : null;
}

async function quoteLetsExchange(
  fromAsset: CanonicalAsset,
  toAsset: CanonicalAsset,
  fromAmountAtomic: string,
): Promise<ProviderQuoteResult> {
  if (!await isLetsExchangeConfigured()) {
    return { failure: { providerId: "letsexchange", reason: "LetsExchange API credential is not configured." } };
  }
  const catalogResponse = await leRequest("/v2/coins", "GET", undefined, 8_000);
  if (!catalogResponse.ok && (catalogResponse.status === 429 || catalogResponse.status >= 500)) {
    throw new Error(`LetsExchange catalog returned HTTP ${catalogResponse.status}`);
  }
  if (!catalogResponse.ok || !Array.isArray(catalogResponse.data)) {
    return { failure: { providerId: "letsexchange", reason: "LetsExchange live network catalog is unavailable." } };
  }
  const networkFrom = liveLetsExchangeNetwork(catalogResponse.data, fromAsset);
  const networkTo = liveLetsExchangeNetwork(catalogResponse.data, toAsset);
  const fromCoin = fromAsset.providerIds.letsexchange;
  const toCoin = toAsset.providerIds.letsexchange;
  if (fromAsset.tokenAddress || toAsset.tokenAddress) {
    return { failure: { providerId: "letsexchange", reason: "The live catalog does not provide the exact contract identity required for this token route." } };
  }
  if (!networkFrom || !networkTo || !fromCoin || !toCoin) {
    return { failure: { providerId: "letsexchange", reason: "LetsExchange did not confirm both exact coin/network variants as active." } };
  }
  const amount = atomicToDecimal(fromAmountAtomic, fromAsset.decimals);
  const response = await leRequest("/v1/info", "POST", {
    from: fromCoin,
    to: toCoin,
    network_from: networkFrom,
    network_to: networkTo,
    amount,
  }, 8_000);
  if (!response.ok && (response.status === 429 || response.status >= 500)) {
    throw new Error(`LetsExchange quote returned HTTP ${response.status}`);
  }
  if (!response.ok) {
    return { failure: { providerId: "letsexchange", reason: `LetsExchange estimate failed (HTTP ${response.status}).` } };
  }
  const info = safeJson(response.data);
  const record = quoteRecord({
    providerId: "letsexchange",
    fromAsset, toAsset, fromAmountAtomic,
    toAmount: info.estimated_to ?? info.to_amount,
    minAmount: info.min_amount,
    maxAmount: info.max_amount,
    provenance: "https://api.letsexchange.io/api/v1/info",
  });
  if (!record) {
    return { failure: { providerId: "letsexchange", reason: "LetsExchange output or bounds do not match exact token precision." } };
  }
  const rangeFailure = quoteRangeFailure(record);
  return rangeFailure ? { failure: rangeFailure } : { quote: record };
}

export function deriveQuoteSampleAmounts(amountAtomic: string): string[] {
  if (!/^[1-9]\d*$/.test(amountAtomic)) throw new Error("Amount must be a positive integer in atomic units");
  const amount = BigInt(amountAtomic);
  if ((amount * 2n).toString().length > 78) throw new Error("Amount exceeds the supported 78-digit atomic range");
  return [...new Set([
    (amount / 2n).toString(),
    amount.toString(),
    (amount * 2n).toString(),
  ].filter((value) => value !== "0"))];
}

export async function getProviderQuoteDepth(
  args: { fromAssetId: string; toAssetId: string; amountInAtomic: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{
  samples: string[];
  quotes: ProviderQuote[];
  failures: QuoteFailure[];
  executionStatus: "disabled";
  bookSeparation: string;
}> {
  const fromAsset = assetFor(args.fromAssetId);
  const toAsset = assetFor(args.toAssetId);
  if (!fromAsset || !toAsset) throw new Error("Unsupported canonical asset identity");
  if (fromAsset.id === toAsset.id) throw new Error("Input and output assets must differ");
  if (!/^[1-9]\d*$/.test(args.amountInAtomic)) throw new Error("Amount must be a positive integer in atomic units");

  const samples = deriveQuoteSampleAmounts(args.amountInAtomic);
  const quotes: ProviderQuote[] = [];
  const failures: QuoteFailure[] = [];
  const providerIds: UniversalProviderId[] = ["changenow", "simpleswap", "letsexchange"];

  for (const sample of samples) {
    for (const providerId of providerIds) {
      try {
        const result = await runProviderRequest(providerId, () => {
          if (providerId === "changenow") return quoteChangeNOW(fromAsset, toAsset, sample, fetchImpl);
          if (providerId === "simpleswap") return quoteSimpleSwap(fromAsset, toAsset, sample, fetchImpl);
          return quoteLetsExchange(fromAsset, toAsset, sample);
        });
        if (result.quote) quotes.push(result.quote);
        if (result.failure) failures.push({ ...result.failure, sampleAmountAtomic: sample });
      } catch {
        failures.push({
          providerId,
          sampleAmountAtomic: sample,
          reason: "Provider request failed or its circuit breaker is open. No order was created.",
        });
      }
    }
  }

  return {
    samples,
    quotes,
    failures,
    executionStatus: "disabled",
    bookSeparation: "These are amount-specific provider quote observations, not resting orders, fills, or native escrow orderbook depth.",
  };
}

export function resolveCanonicalAsset(symbol: string, network: string | null | undefined): CanonicalAsset | null {
  const normalizedSymbol = symbol.trim().toUpperCase();
  const normalizedNetwork = String(network ?? "").trim().toUpperCase();
  if (!normalizedNetwork) return null;
  const matches = CANONICAL_ASSETS.filter((asset) =>
    asset.symbol === normalizedSymbol
    && asset.legacyNetworkAliases.includes(normalizedNetwork)
  );
  return matches.length === 1 ? matches[0] : null;
}
