/**
 * withdrawalProcessor.ts — OrahDEX
 *
 * Automatically broadcasts on-chain withdrawals the moment a user requests one.
 *
 * Supported networks:
 *   EVM (evm)  — ETH, BNB, MATIC, AVAX, FTM and any ERC-20/BEP-20/Polygon token
 *   BSV (bsv)  — Bitcoin SV P2PKH transfer via WhatsOnChain
 *   BCH (bch)  — Bitcoin Cash (same signing path as BSV, different broadcast endpoint)
 *
 * Hot wallet config (env vars):
 *   EXCHANGE_HOT_WALLET_KEY  — 0x-prefixed EVM private key (all EVM chains share one key)
 *   BSV_SETTLEMENT_KEY       — BSV WIF key (re-uses the settlement wallet)
 *
 * If a key is absent the request stays "pending" for manual admin processing.
 */

import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  type Address,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { formatUnits, parseUnits, pow10 } from "./money.js";
import { getOrCreateWallet, fetchWalletBalance, buildAndBroadcastBsvTx, isBsvAddress } from "./bsvWallet.js";
import { getOrCreateEvmHotWallet, getEvmHotWalletAddress } from "./exchangeHotWallet.js";
import { getVaultAddress, isVaultConfigured, resolveTokenInfo, vaultWithdraw } from "./orahVault.js";
import { logger } from "./logger.js";
import { BSV_NET } from "./bsvNetworkConfig.js";
import { spotGateDecision } from "./spotTradingFlags.mjs";

// DW-02: fresh halt recheck at the processor/broadcast boundary. Entry-point
// authorization can go stale while a withdrawal waits; never broadcast on it.
function assertWithdrawalsAllowed(): void {
  const gate = spotGateDecision("withdrawals", process.env);
  if (!gate.allowed) throw new Error(`Withdrawal broadcast refused: ${gate.code}.`);
}

/** DW-R06: invoked immediately before transmission (after signing where
 *  the signed txid is known first, e.g. BSV). Throwing prevents sending. */
export type BroadcastGuard = (info?: { txid?: string }) => Promise<void> | void;

/**
 * DW-R03 confirmation floor. DW_MIN_CONFIRMATIONS overrides every
 * network when set to a positive integer; a malformed value fails
 * closed (nothing can ever confirm) rather than silently weakening.
 */
export function dwMinConfirmations(network: string): number {
  const raw = process.env.DW_MIN_CONFIRMATIONS;
  if (raw !== undefined && raw.trim() !== "") {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : Number.MAX_SAFE_INTEGER;
  }
  const net = normalizeWithdrawalNetwork(network);
  if (net === "bsv" || net === "bsv-test" || net === "sol") return 1;
  return 6;
}

/** Server-fetched chain evidence; `source: "server"` is set only here. */
export interface WithdrawalEvidence {
  source: "server";
  verified: true;
  txid: string;
  network: string;
  asset: string;
  amount: string;
  recipient: string;
  sender: string;
  confirmations: number;
}
import {
  getSolHotWallet,
  getSolBalance,
  getSolRecentBlockhash,
  buildAndSignSolTransfer,
  broadcastSolTx,
  getSolFinalizedSlot,
  getSolFinalizedTx,
  solKeypairAddress,
} from "./solanaWallet.js";

// ── EVM chain registry ─────────────────────────────────────────────────────────

interface EvmChain {
  id:          number;
  name:        string;
  rpcUrl:      string;
  explorer:    string;
  nativeToken: string;
}

const EVM_REGISTRY: Record<string, EvmChain> = {
  ETH:    { id: 1,       name: "Ethereum",   rpcUrl: process.env.ETH_RPC_URL      ?? "https://ethereum.publicnode.com",            explorer: "https://etherscan.io",              nativeToken: "ETH"  },
  BNB:    { id: 56,      name: "BNB Chain",  rpcUrl: process.env.BSC_RPC_URL      ?? "https://bsc.publicnode.com",                 explorer: "https://bscscan.com",               nativeToken: "BNB"  },
  MATIC:  { id: 137,     name: "Polygon",    rpcUrl: process.env.POLYGON_RPC_URL  ?? "https://polygon.publicnode.com",             explorer: "https://polygonscan.com",           nativeToken: "MATIC"},
  AVAX:   { id: 43114,   name: "Avalanche",  rpcUrl: process.env.AVAX_RPC_URL     ?? "https://avalanche-c-chain.publicnode.com",   explorer: "https://snowtrace.io",              nativeToken: "AVAX" },
  FTM:    { id: 250,     name: "Fantom",     rpcUrl: process.env.FTM_RPC_URL      ?? "https://rpcapi.fantom.network",              explorer: "https://ftmscan.com",               nativeToken: "FTM"  },
  BASE:   { id: 8453,    name: "Base",       rpcUrl: process.env.BASE_RPC_URL     ?? "https://base.publicnode.com",                explorer: "https://basescan.org",              nativeToken: "ETH"  },
  ARB:    { id: 42161,   name: "Arbitrum",   rpcUrl: process.env.ARB_RPC_URL      ?? "https://arbitrum-one.publicnode.com",        explorer: "https://arbiscan.io",               nativeToken: "ETH"  },
  OP:     { id: 10,      name: "Optimism",   rpcUrl: process.env.OP_RPC_URL       ?? "https://optimism.publicnode.com",            explorer: "https://optimistic.etherscan.io",   nativeToken: "ETH"  },
  ZKSYNC: { id: 324,     name: "zkSync Era", rpcUrl: process.env.ZKSYNC_RPC_URL   ?? "https://mainnet.era.zksync.io",              explorer: "https://explorer.zksync.io",        nativeToken: "ETH"  },
  LINEA:  { id: 59144,   name: "Linea",      rpcUrl: process.env.LINEA_RPC_URL    ?? "https://linea.publicnode.com",               explorer: "https://lineascan.build",           nativeToken: "ETH"  },
  SCROLL: { id: 534352,  name: "Scroll",     rpcUrl: process.env.SCROLL_RPC_URL   ?? "https://rpc.scroll.io",                      explorer: "https://scrollscan.com",            nativeToken: "ETH"  },
  BLAST:  { id: 81457,   name: "Blast",      rpcUrl: process.env.BLAST_RPC_URL    ?? "https://rpc.blast.io",                       explorer: "https://blastscan.io",              nativeToken: "ETH"  },
  MODE:   { id: 34443,   name: "Mode",       rpcUrl: process.env.MODE_RPC_URL     ?? "https://mainnet.mode.network",               explorer: "https://modescan.io",               nativeToken: "ETH"  },
  TAIKO:  { id: 167000,  name: "Taiko",      rpcUrl: process.env.TAIKO_RPC_URL    ?? "https://rpc.mainnet.taiko.xyz",              explorer: "https://taikoscan.io",              nativeToken: "ETH"  },
  // ── Testnets (use by setting EVM_USE_TESTNET=1, or routing via network='sepolia') ──
  SEPOLIA:    { id: 11155111, name: "Sepolia",      rpcUrl: process.env.SEPOLIA_RPC_URL     ?? "https://ethereum-sepolia.publicnode.com", explorer: "https://sepolia.etherscan.io",     nativeToken: "ETH" },
  BASE_SEP:   { id: 84532,    name: "Base Sepolia", rpcUrl: process.env.BASE_SEPOLIA_RPC_URL ?? "https://base-sepolia.publicnode.com",    explorer: "https://sepolia.basescan.org",     nativeToken: "ETH" },
  ARB_SEP:    { id: 421614,   name: "Arbitrum Sepolia", rpcUrl: process.env.ARB_SEPOLIA_RPC_URL ?? "https://arbitrum-sepolia.publicnode.com", explorer: "https://sepolia.arbiscan.io", nativeToken: "ETH" },
};

// When EVM_USE_TESTNET=1 the registry and chain map auto-route ETH-family
// withdrawals to their Sepolia equivalents. Lets the operator drain a testnet
// hot-wallet balance instead of mainnet for testing or when mainnet is unfunded.
export const EVM_USE_TESTNET = process.env.EVM_USE_TESTNET === "1" || process.env.EVM_USE_TESTNET === "true";
const TESTNET_REMAP: Record<number, number> = {
  1:    11155111,   // ETH mainnet → Sepolia
  8453: 84532,      // Base → Base Sepolia
  42161: 421614,    // Arbitrum → Arbitrum Sepolia
};

// Maps the l2.chainId keys used in the Bridge UI → EVM_REGISTRY keys
const BRIDGE_CHAIN_TO_REGISTRY: Record<string, string> = {
  eth:    "ETH",
  ethereum: "ETH",
  bnb:    "BNB",
  bsc:    "BNB",
  poly:   "MATIC",
  polygon: "MATIC",
  matic:  "MATIC",
  avax:   "AVAX",
  avalanche: "AVAX",
  ftm:    "FTM",
  fantom: "FTM",
  base:   "BASE",
  arb:    "ARB",
  arbitrum: "ARB",
  op:     "OP",
  optimism: "OP",
  zksync: "ZKSYNC",
  linea:  "LINEA",
  scroll: "SCROLL",
  blast:  "BLAST",
  mode:   "MODE",
  taiko:  "TAIKO",
  sepolia:     "SEPOLIA",
  base_sep:    "BASE_SEP",
  basesepolia: "BASE_SEP",
  arb_sep:     "ARB_SEP",
  "arb-sep":   "ARB_SEP",
  "base-sepolia": "BASE_SEP",
  "arbitrum-sepolia": "ARB_SEP",
};

// ── ERC-20 token registry (symbol → per-chainId contract + decimals) ──────────

interface TokenInfo { address: Address; decimals: number }

const ERC20_TOKENS: Record<string, Record<number, TokenInfo>> = {
  USDT: {
    1:   { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6  },
    56:  { address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 },
    137: { address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6  },
  },
  USDC: {
    1:   { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6  },
    56:  { address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18 },
    137: { address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", decimals: 6  },
  },
  DAI: {
    1:   { address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18 },
    56:  { address: "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3", decimals: 18 },
    137: { address: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", decimals: 18 },
  },
  BUSD: {
    56:  { address: "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", decimals: 18 },
  },
  CAKE: {
    56:  { address: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", decimals: 18 },
  },
  LINK: {
    1:   { address: "0x514910771AF9Ca656af840dff83E8264EcF986CA", decimals: 18 },
  },
  AAVE: {
    1:   { address: "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9", decimals: 18 },
  },
  UNI:  {
    1:   { address: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", decimals: 18 },
  },
  MATIC: {
    1:   { address: "0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0", decimals: 18 },
  },
};

const ERC20_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

// ── Helper: determine which EVM chain to use for a given asset ────────────────

function assetToChainId(asset: string): number {
  const CHAIN_MAP: Record<string, number> = {
    ETH: 1, USDT: 1, USDC: 1, DAI: 1, LINK: 1, AAVE: 1, UNI: 1,
    BNB: 56, BUSD: 56, CAKE: 56,
    MATIC: 137,
    AVAX: 43114,
    FTM: 250,
  };
  const mapped = CHAIN_MAP[asset.toUpperCase()];
  if (!mapped) {
    throw new Error(
      `Cannot determine EVM chain for asset '${asset}' from the legacy "evm" network key. ` +
      `Use a specific network key (e.g. "eth", "base", "arb", "op", "bsc") or supply chainIdOverride.`,
    );
  }
  return mapped;
}

/** Find an EVM chain config by chain ID */
function chainById(id: number): EvmChain | undefined {
  return Object.values(EVM_REGISTRY).find(c => c.id === id);
}

const WITHDRAWAL_NETWORK_ALIASES: Record<string, string> = {
  bsv_test: "bsv-test",
  "bsv-testnet": "bsv-test",
  solana: "sol",
  ethereum: "eth",
  bsc: "bnb",
  polygon: "poly",
  matic: "poly",
  avalanche: "avax",
  fantom: "ftm",
  arbitrum: "arb",
  optimism: "op",
  "base-sepolia": "base_sep",
  "arbitrum-sepolia": "arb_sep",
  "arb-sep": "arb_sep",
};

export function normalizeWithdrawalNetwork(network: string): string {
  const normalized = String(network ?? "").trim().toLowerCase();
  return WITHDRAWAL_NETWORK_ALIASES[normalized] ?? normalized;
}

function assetIsAvailableOnChain(asset: string, chain: EvmChain): boolean {
  return chain.nativeToken === asset || Boolean(ERC20_TOKENS[asset]?.[chain.id]);
}

/** True only for tuples the processor can send as the requested asset on that network. */
export function isSupportedWithdrawalAssetNetwork(asset: string, network: string): boolean {
  const symbol = String(asset ?? "").trim().toUpperCase();
  const net = normalizeWithdrawalNetwork(network);
  if (!symbol || !net) return false;

  if (net === "bsv" || net === "bsv-test") return symbol === "BSV";
  if (net === "sol") return symbol === "SOL";

  if (net === "evm") {
    try {
      const baseChainId = assetToChainId(symbol);
      const chainId = EVM_USE_TESTNET && TESTNET_REMAP[baseChainId]
        ? TESTNET_REMAP[baseChainId]
        : baseChainId;
      const chain = chainById(chainId);
      return Boolean(chain && assetIsAvailableOnChain(symbol, chain));
    } catch {
      return false;
    }
  }

  const registryKey = BRIDGE_CHAIN_TO_REGISTRY[net];
  const baseChain = registryKey ? EVM_REGISTRY[registryKey] : undefined;
  if (!baseChain) return false;
  const chainId = EVM_USE_TESTNET && TESTNET_REMAP[baseChain.id]
    ? TESTNET_REMAP[baseChain.id]
    : baseChain.id;
  const chain = chainById(chainId);
  return Boolean(chain && assetIsAvailableOnChain(symbol, chain));
}

export function getWithdrawalAssetDecimals(asset: string, network: string): number | null {
  if (!isSupportedWithdrawalAssetNetwork(asset, network)) return null;

  const symbol = String(asset ?? "").trim().toUpperCase();
  const net = normalizeWithdrawalNetwork(network);
  if (net === "bsv" || net === "bsv-test") return 8;
  if (net === "sol") return 9;

  try {
    const registryKey = net === "evm" ? null : BRIDGE_CHAIN_TO_REGISTRY[net];
    const baseChainId = net === "evm"
      ? assetToChainId(symbol)
      : EVM_REGISTRY[registryKey ?? ""]?.id;
    if (!baseChainId) return null;

    const chainId = EVM_USE_TESTNET && TESTNET_REMAP[baseChainId]
      ? TESTNET_REMAP[baseChainId]
      : baseChainId;
    const chain = chainById(chainId);
    if (!chain || !assetIsAvailableOnChain(symbol, chain)) return null;
    if (chain.nativeToken === symbol) return 18;
    return ERC20_TOKENS[symbol]?.[chainId]?.decimals ?? null;
  } catch {
    return null;
  }
}

export function normalizeWithdrawalAmount(
  asset: string,
  network: string,
  input: unknown,
): {
  amount: string;
  assetRaw: bigint;
  ledgerRaw: bigint;
  ledgerAmount: string;
  decimals: number;
} | null {
  const decimals = getWithdrawalAssetDecimals(asset, network);
  if (decimals === null || decimals < 0 || decimals > 18) return null;

  if (typeof input !== "string") return null;
  const amountText = input.trim();
  if (!amountText || amountText.length > 80) return null;

  try {
    const assetRaw = parseUnits(amountText, decimals);
    if (assetRaw <= 0n) return null;
    const ledgerRaw = assetRaw * pow10(18 - decimals);
    return {
      amount: formatUnits(assetRaw, decimals),
      assetRaw,
      ledgerRaw,
      ledgerAmount: formatUnits(ledgerRaw, 18),
      decimals,
    };
  } catch {
    return null;
  }
}


// ── DW-R01/R03 server-side evidence verification ─────────────────────────────
//
// The ONLY source of completion evidence. Fetches the transaction itself
// and binds txid + network + asset + exact amount + recipient + platform
// sender + confirmations. Caller-supplied evidence is never accepted
// anywhere; manual completion and automatic completion both end here.

const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

function resolveEvmChain(asset: string, net: string): EvmChain | null {
  try {
    const baseChainId = net === "evm"
      ? assetToChainId(asset)
      : EVM_REGISTRY[BRIDGE_CHAIN_TO_REGISTRY[net] ?? ""]?.id;
    if (!baseChainId) return null;
    const chainId = EVM_USE_TESTNET && TESTNET_REMAP[baseChainId]
      ? TESTNET_REMAP[baseChainId] : baseChainId;
    return chainById(chainId) ?? null;
  } catch { return null; }
}

async function platformEvmSenders(): Promise<string[]> {
  const senders: string[] = [];
  try {
    const hot = await getEvmHotWalletAddress();
    if (hot) senders.push(hot.toLowerCase());
  } catch { /* unconfigured hot wallet: no sender can be proven */ }
  const vault = getVaultAddress();
  if (vault) senders.push(String(vault).toLowerCase());
  return senders;
}

export async function verifyWithdrawalTxEvidence(params: {
  asset: string; amount: string; network: string; recipient: string; txid: string;
}): Promise<{ evidence: WithdrawalEvidence | null; reason: string }> {
  const net = normalizeWithdrawalNetwork(params.network);
  const asset = String(params.asset).toUpperCase();
  const txid = String(params.txid ?? "").trim();
  const deny = (reason: string) => ({ evidence: null, reason });
  if (!txid) return deny("txid required");
  if (!isSupportedWithdrawalAssetNetwork(asset, net)) {
    return deny(`unsupported asset/network ${asset}/${net}`);
  }
  const normalized = normalizeWithdrawalAmount(asset, net, params.amount);
  if (!normalized) return deny("amount invalid for asset precision");
  const floor = dwMinConfirmations(net);
  const base = {
    source: "server" as const, verified: true as const, txid,
    network: net, asset, amount: normalized.amount, recipient: params.recipient,
  };

  try {
    if (net === "bsv" || net === "bsv-test") {
      if (!/^[0-9a-fA-F]{64}$/.test(txid)) return deny("BSV txid malformed");
      const res = await fetch(`${BSV_NET.wocBase}/tx/hash/${txid}`, {
        signal: AbortSignal.timeout(8_000),
        headers: { "User-Agent": "OrahDEX/1.0" },
      });
      if (!res.ok) return deny(`BSV tx lookup failed (${res.status})`);
      const tx: any = await res.json();
      if (String(tx?.txid ?? "").toLowerCase() !== txid.toLowerCase()) {
        return deny("BSV txid mismatch");
      }
      const blockheight = Number(tx?.blockheight ?? 0);
      let confirmations = Number(tx?.confirmations ?? 0);
      if (!Number.isSafeInteger(confirmations) || confirmations < 1) {
        if (blockheight > 0) {
          const infoRes = await fetch(`${BSV_NET.wocBase}/chain/info`, {
            signal: AbortSignal.timeout(8_000), headers: { "User-Agent": "OrahDEX/1.0" },
          });
          const info: any = infoRes.ok ? await infoRes.json() : null;
          const tip = Number(info?.blocks ?? 0);
          confirmations = tip >= blockheight ? tip - blockheight + 1 : 0;
        } else confirmations = 0;
      }
      if (confirmations < floor) return deny(`BSV confirmations ${confirmations} < ${floor}`);
      const satoshis = parseUnits(normalized.amount, 8);
      let paid = 0n;
      for (const out of Array.isArray(tx?.vout) ? tx.vout : []) {
        const addrs: string[] = out?.scriptPubKey?.addresses ?? [];
        if (addrs.includes(params.recipient)) {
          const v = out?.value;
          paid += typeof v === "number"
            ? parseUnits(v.toFixed(8), 8) : parseUnits(String(v ?? "0"), 8);
        }
      }
      if (paid !== satoshis) return deny("BSV recipient amount mismatch");
      const hot = await getOrCreateWallet();
      const inputAddrs: string[] = (Array.isArray(tx?.vin) ? tx.vin : [])
        .map((v: any) => v?.addr).filter((a: unknown) => typeof a === "string");
      if (!inputAddrs.includes(hot.address)) {
        return deny("BSV sender is not the platform hot wallet (or input addresses unavailable)");
      }
      return { evidence: { ...base, sender: hot.address, confirmations }, reason: "ok" };
    }

    if (net === "sol") {
      const tx = await getSolFinalizedTx(txid);
      if (!tx) return deny("SOL tx not finalized or not found");
      if (tx.err) return deny("SOL tx failed on-chain");
      const lamports = parseUnits(normalized.amount, 9);
      const recipientIdx = tx.accountKeys.indexOf(params.recipient);
      if (recipientIdx < 0) return deny("SOL recipient not in tx accounts");
      const delta = BigInt(tx.postBalances[recipientIdx] ?? 0)
        - BigInt(tx.preBalances[recipientIdx] ?? 0);
      if (delta !== lamports) return deny("SOL recipient amount mismatch");
      const hotAddr = solKeypairAddress(await getSolHotWallet());
      if (tx.accountKeys[0] !== hotAddr) return deny("SOL sender is not the platform hot wallet");
      const confirmations = Math.max(1, (await getSolFinalizedSlot()) - tx.slot + 1);
      if (confirmations < floor) return deny(`SOL confirmations ${confirmations} < ${floor}`);
      return { evidence: { ...base, sender: hotAddr, confirmations }, reason: "ok" };
    }

    // EVM networks.
    if (!/^0x[0-9a-fA-F]{64}$/.test(txid)) return deny("EVM txid malformed");
    const chain = resolveEvmChain(asset, net);
    if (!chain) return deny("EVM chain unresolved");
    const senders = await platformEvmSenders();
    if (senders.length === 0) return deny("no platform payout wallet configured to bind sender");
    const client = createPublicClient({ transport: http(chain.rpcUrl) });
    const hash = txid as `0x${string}`;
    const [tx, receipt, head] = await Promise.all([
      client.getTransaction({ hash }).catch(() => null),
      client.getTransactionReceipt({ hash }).catch(() => null),
      client.getBlockNumber(),
    ]);
    if (!tx || !receipt) return deny("EVM tx or receipt not found (unconfirmed?)");
    if (receipt.status !== "success") return deny("EVM tx reverted");
    const confirmations = Number(head - receipt.blockNumber + 1n);
    if (confirmations < floor) return deny(`EVM confirmations ${confirmations} < ${floor}`);
    const recipient = params.recipient.toLowerCase();
    if (chain.nativeToken === asset) {
      if ((tx.to ?? "").toLowerCase() !== recipient) return deny("EVM recipient mismatch");
      if (tx.value !== parseUnits(normalized.amount, 18)) return deny("EVM amount mismatch");
      const sender = tx.from.toLowerCase();
      if (!senders.includes(sender)) return deny("EVM sender is not a platform payout wallet");
      return { evidence: { ...base, sender, confirmations }, reason: "ok" };
    }
    const token = ERC20_TOKENS[asset]?.[chain.id] ?? resolveTokenInfo(asset, chain.id);
    if (!token) return deny("ERC-20 contract unknown for asset/chain");
    const wantRaw = parseUnits(normalized.amount, token.decimals);
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== token.address.toLowerCase()) continue;
      if (log.topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
      const from = `0x${(log.topics[1] ?? "").slice(-40)}`.toLowerCase();
      const to = `0x${(log.topics[2] ?? "").slice(-40)}`.toLowerCase();
      if (to !== recipient || !senders.includes(from)) continue;
      if (BigInt(log.data) !== wantRaw) continue;
      return { evidence: { ...base, sender: from, confirmations }, reason: "ok" };
    }
    return deny("no matching ERC-20 Transfer from a platform wallet to recipient for exact amount");
  } catch (err: any) {
    return deny(`evidence verification failed: ${(err?.message ?? err).toString().slice(0, 160)}`);
  }
}

// ── EVM withdrawal ─────────────────────────────────────────────────────────────

interface BroadcastOutcome {
  txid: string; explorer: string;
  evidence: WithdrawalEvidence | null;
  arcTxid?: string | null; arcStatus?: string | null;
}

async function processEvmWithdrawal(params: {
  asset:      string;
  amount:     string;
  recipient:  string;
  network:    string;
  chainIdOverride?: number;
  guard?: BroadcastGuard;
}): Promise<BroadcastOutcome> {
  // Validate chainIdOverride when provided — guards against silent bugs where
  // a caller passes a floating-point, negative, or absurdly large chain ID.
  if (params.chainIdOverride !== undefined) {
    const id = params.chainIdOverride;
    if (!Number.isInteger(id) || id <= 0 || id > 2_147_483_647) {
      throw new Error(
        `Invalid chainIdOverride ${id}: must be a positive 32-bit integer (received ${typeof id} ${id})`,
      );
    }
  }
  const baseChainId = params.chainIdOverride ?? assetToChainId(params.asset);
  const chainId     = EVM_USE_TESTNET && TESTNET_REMAP[baseChainId] ? TESTNET_REMAP[baseChainId] : baseChainId;
  const chain       = chainById(chainId);
  if (chainId !== baseChainId) {
    logger.info({ from: baseChainId, to: chainId, asset: params.asset }, "EVM_USE_TESTNET=1 → routing withdrawal to testnet");
  }
  if (!chain) throw new Error(`No EVM chain config for chainId ${chainId}`);

  const assetUp  = params.asset.toUpperCase();
  const isNative = chain.nativeToken === assetUp;

  // ── Vault path: ERC-20 tokens when VAULT_CONTRACT_ADDRESS is set ───────────
  if (!isNative && isVaultConfigured()) {
    try {
      const result = await vaultWithdraw({
        asset:     assetUp,
        amount:    params.amount,
        recipient: params.recipient,
        chainId,
        minConfirmations: dwMinConfirmations(params.network),
        // DW-R06: guard runs inside vaultWithdraw immediately before
        // writeContract transmits.
        guard: async () => { assertWithdrawalsAllowed(); await params.guard?.(); },
      });
      logger.info({ txHash: result.txHash, vault: result.vault, asset: assetUp, chainId, confirmed: result.confirmed }, "EVM withdrawal via vault");
      const evidence = result.confirmed
        ? (await verifyWithdrawalTxEvidence({ ...params, txid: result.txHash })).evidence
        : null;
      return { txid: result.txHash, explorer: result.explorer, evidence };
    } catch (vaultErr: any) {
      // A provider error can happen after a broadcast. Never send the same
      // withdrawal from the hot wallet unless the vault result is proven not
      // to have moved funds.
      logger.error(
        { err: vaultErr?.message, asset: assetUp, chainId },
        "vault withdrawal failed or is uncertain; refusing hot-wallet fallback",
      );
      throw Object.assign(new Error(
        "Vault withdrawal failed or has an uncertain outcome. Reconcile on-chain before retrying.",
        { cause: vaultErr },
      ), { txid: vaultErr?.txid });
    }
  }

  // ── Hot-wallet direct path (native tokens + vault fallback) ───────────────
  const hotWallet = await getOrCreateEvmHotWallet();
  const account   = privateKeyToAccount(hotWallet.privKeyHex);

  const viemChain = {
    id:   chain.id,
    name: chain.name,
    nativeCurrency: { name: chain.nativeToken, symbol: chain.nativeToken, decimals: 18 },
    rpcUrls: { default: { http: [chain.rpcUrl] } },
  };

  const publicClient = createPublicClient({ chain: viemChain, transport: http(chain.rpcUrl) });
  const walletClient = createWalletClient({ account, chain: viemChain, transport: http(chain.rpcUrl) });

  let txHash: `0x${string}`;

  if (isNative) {
    // ── Native token transfer (ETH, BNB, MATIC, AVAX, FTM) ──────────────────
    // Use parseUnits (string → BigInt) to avoid IEEE-754 precision loss on
    // large balances (> ~9007 ETH would overflow Number.MAX_SAFE_INTEGER).
    const weiAmount = parseUnits(params.amount, 18);
    assertWithdrawalsAllowed();
    await params.guard?.();
    txHash = await walletClient.sendTransaction({
      to:    params.recipient as Address,
      value: weiAmount,
    });
  } else {
    // ── ERC-20 direct transfer (vault not configured or vault fallback) ───────
    const tokenInfo = ERC20_TOKENS[assetUp]?.[chainId];
    if (!tokenInfo) throw new Error(`No ERC-20 contract known for ${assetUp} on chainId ${chainId}`);

    // Use parseUnits to avoid precision loss for tokens with up to 18 decimals.
    const tokenAmount = parseUnits(params.amount, tokenInfo.decimals);
    assertWithdrawalsAllowed();
    await params.guard?.();
    txHash = await walletClient.writeContract({
      address:      tokenInfo.address,
      abi:          ERC20_ABI,
      functionName: "transfer",
      args:         [params.recipient as Address, tokenAmount],
    });
  }

  // DW-R03: wait for the confirmation floor and reject reverts. A
  // receipt timeout is NOT success: the hash is returned unconfirmed
  // and the caller stays "processing" until server evidence verifies.
  const floor = dwMinConfirmations(params.network);
  let evidence: WithdrawalEvidence | null = null;
  try {
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash, timeout: 60_000, confirmations: floor,
    });
    if (receipt.status === "reverted") {
      throw Object.assign(new Error(
        `EVM withdrawal transaction reverted on-chain — funds not moved. txHash: ${txHash}`,
      ), { txid: txHash });
    }
    evidence = (await verifyWithdrawalTxEvidence({ ...params, txid: txHash })).evidence;
  } catch (receiptErr: any) {
    const msg: string = receiptErr?.message ?? String(receiptErr);
    if (msg.includes("reverted")) throw receiptErr;
    logger.warn({ txHash }, "withdrawal: receipt not confirmed in time (tx broadcast, awaiting confirmation)");
  }

  const explorer = `${chain.explorer}/tx/${txHash}`;
  logger.info({ txHash, asset: params.asset, amount: params.amount, recipient: params.recipient, chainId, confirmed: Boolean(evidence) }, "EVM withdrawal broadcast");
  return { txid: txHash, explorer, evidence };
}

// ── BSV/BCH withdrawal ─────────────────────────────────────────────────────────

async function processBsvWithdrawal(params: {
  asset:     string;
  amount:    string;
  recipient: string;
  network:   string;
  guard?: BroadcastGuard;
}): Promise<BroadcastOutcome> {
  const wallet = await getOrCreateWallet();
  const balance = await fetchWalletBalance(wallet.address);

  const satoshisRaw = parseUnits(params.amount, 8);
  if (satoshisRaw > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("BSV withdrawal exceeds the safely supported satoshi amount.");
  }
  const satoshis = Number(satoshisRaw);
  const FEE = 500;

  if (balance.totalSatoshis < satoshis + FEE) {
    throw new Error(
      `BSV hot wallet insufficient funds: has ${balance.totalSatoshis} sat, ` +
      `need ${satoshis + FEE} sat (${params.amount} BSV + fee). ` +
      `Fund address ${wallet.address} to enable auto-withdrawals.`
    );
  }

  const result = await buildAndBroadcastBsvTx(
    params.recipient,
    satoshis,
    wallet,
    balance.utxos,
    FEE,
    {
      // DW-R06: after signing (signed txid known), immediately before
      // ARC/WoC transmission.
      guard: async (info) => { assertWithdrawalsAllowed(); await params.guard?.(info); },
    },
  );

  const explorer = `${BSV_NET.explorer}/tx/${result.txid}`;
  // DW-R03: broadcast/ARC acceptance is not finality. Evidence only
  // verifies once the tx is confirmed on-chain; until then the caller
  // stays "processing" with this txid.
  const evidence = (await verifyWithdrawalTxEvidence({ ...params, txid: result.txid })).evidence;
  logger.info({ txid: result.txid, arcStatus: result.arcStatus, asset: params.asset, amount: params.amount, recipient: params.recipient, confirmed: Boolean(evidence) }, "BSV withdrawal broadcast");
  return { txid: result.txid, explorer, evidence, arcTxid: result.arcTxid, arcStatus: result.arcStatus };
}

// ── SOL withdrawal ─────────────────────────────────────────────────────────────

async function processSolWithdrawal(params: {
  asset:     string;
  amount:    string;
  recipient: string;
  network:   string;
  guard?: BroadcastGuard;
}): Promise<BroadcastOutcome> {
  const wallet    = await getSolHotWallet();
  const hotAddr   = solKeypairAddress(wallet);
  const lamports  = parseUnits(params.amount, 9);

  // Check the hot wallet's on-chain balance before attempting the transfer
  const walletLamports = await getSolBalance(hotAddr);
  const FEE_LAMPORTS   = 5000n; // ~0.000005 SOL standard fee
  if (walletLamports < lamports + FEE_LAMPORTS) {
    throw new Error(
      `SOL hot wallet insufficient funds: has ${walletLamports} lamports, ` +
      `need ${lamports + FEE_LAMPORTS} lamports (${params.amount} SOL + fee). ` +
      `Fund address ${hotAddr} to enable auto-withdrawals.`,
    );
  }

  const recentBlockhash = await getSolRecentBlockhash();
  const signedTx = await buildAndSignSolTransfer({
    fromKeypair:     wallet,
    toPubkey:        params.recipient,
    lamports,
    recentBlockhash,
  });

  const txid = await broadcastSolTx(signedTx, async () => {
    assertWithdrawalsAllowed();
    await params.guard?.();
  });
  const explorer = `https://solscan.io/tx/${txid}`;

  // DW-R03: poll for finalized evidence; a submitted signature alone
  // never completes the withdrawal.
  let evidence: WithdrawalEvidence | null = null;
  for (let attempt = 0; attempt < 10 && !evidence; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 2_000));
    evidence = (await verifyWithdrawalTxEvidence({ ...params, txid })).evidence;
  }
  logger.info(
    { txid, asset: params.asset, amount: params.amount, recipient: params.recipient, confirmed: Boolean(evidence) },
    "SOL withdrawal broadcast",
  );
  return { txid, explorer, evidence };
}

// ── Public entry point ─────────────────────────────────────────────────────────

export interface ProcessResult {
  /**
   * DW-R03: "completed" ONLY with server-verified confirmed evidence.
   * "processing" = broadcast (or possibly broadcast) without finality —
   * reconcile, never refund/retry. "pending" = definitively nothing
   * was transmitted.
   */
  status:    "completed" | "processing" | "pending";
  broadcastState: "none" | "broadcast" | "uncertain";
  txid?:     string;
  explorer?: string;
  note?:     string;
  evidence?: WithdrawalEvidence | null;
  arcTxid?:  string | null;
  arcStatus?: string | null;
}

const EVM_ADDRESS_RE  = /^0x[0-9a-fA-F]{40}$/;
const BSV_ADDRESS_RE  = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$|^q[a-z0-9]{41,}$/;
const SOL_ADDRESS_RE  = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function outcomeResult(outcome: BroadcastOutcome): ProcessResult {
  if (outcome.evidence) {
    return {
      status: "completed", broadcastState: "broadcast",
      txid: outcome.txid, explorer: outcome.explorer, evidence: outcome.evidence,
      arcTxid: outcome.arcTxid ?? null, arcStatus: outcome.arcStatus ?? null,
    };
  }
  return {
    status: "processing", broadcastState: "broadcast",
    txid: outcome.txid, explorer: outcome.explorer, evidence: null,
    arcTxid: outcome.arcTxid ?? null, arcStatus: outcome.arcStatus ?? null,
    note: "Broadcast submitted; awaiting confirmed on-chain evidence before completion. Do not retry or refund.",
  };
}

export async function processWithdrawal(params: {
  asset:     string;
  amount:    string;
  network:   string;
  recipient: string;
  /** DW-R06 transmission guard (halt revalidation + journal flip). */
  guard?: BroadcastGuard;
}): Promise<ProcessResult> {
  const net = normalizeWithdrawalNetwork(params.network);
  const noBroadcast = (note: string): ProcessResult =>
    ({ status: "pending", broadcastState: "none", note });

  if (!isSupportedWithdrawalAssetNetwork(params.asset, net)) {
    return noBroadcast(
      `Unsupported asset/network combination (${String(params.asset).toUpperCase()} on ${String(params.network).toUpperCase()}); no broadcast attempted.`);
  }
  const normalizedAmount = normalizeWithdrawalAmount(params.asset, net, params.amount);
  if (!normalizedAmount) {
    return noBroadcast(
      `Invalid amount for ${String(params.asset).toUpperCase()} precision; no broadcast attempted.`);
  }
  const gate = spotGateDecision("withdrawals", process.env);
  if (!gate.allowed) {
    return noBroadcast(`Withdrawal processing halted (${gate.code}); no broadcast attempted.`);
  }

  // Track whether the transmission guard fired: failures before it are
  // definitively no-broadcast; failures after it are uncertain.
  let guardFired = false;
  const guard: BroadcastGuard = async (info) => {
    await params.guard?.(info);
    guardFired = true;
  };
  const exactParams = {
    asset: params.asset, amount: normalizedAmount.amount,
    recipient: params.recipient, network: net, guard,
  };

  try {
    if (net === "evm") {
      if (!EVM_ADDRESS_RE.test(params.recipient)) {
        return noBroadcast(`Invalid EVM recipient address: ${params.recipient}; no broadcast attempted.`);
      }
      return outcomeResult(await processEvmWithdrawal(exactParams));
    }
    const registryKey = BRIDGE_CHAIN_TO_REGISTRY[net];
    if (registryKey) {
      if (!EVM_ADDRESS_RE.test(params.recipient)) {
        return noBroadcast(`Invalid EVM recipient address for ${net}: ${params.recipient}; no broadcast attempted.`);
      }
      const chainCfg = EVM_REGISTRY[registryKey];
      if (!chainCfg) return noBroadcast(`No EVM registry config for key ${registryKey}; no broadcast attempted.`);
      return outcomeResult(await processEvmWithdrawal({ ...exactParams, chainIdOverride: chainCfg.id }));
    }
    if (net === "bsv-test") {
      if (!BSV_NET.isTestnet) {
        return noBroadcast("Refusing BSV testnet withdrawal while the server is configured for mainnet; no broadcast attempted.");
      }
      if (!isBsvAddress(params.recipient, "test")) {
        return noBroadcast("Invalid BSV testnet recipient address; no broadcast attempted.");
      }
      return outcomeResult(await processBsvWithdrawal(exactParams));
    }
    if (net === "bsv" || net === "bch") {
      if (net === "bsv" && BSV_NET.isTestnet) {
        return noBroadcast("Refusing BSV mainnet withdrawal while the server is configured for testnet; no broadcast attempted.");
      }
      if (!BSV_ADDRESS_RE.test(params.recipient)) {
        return noBroadcast(`Invalid BSV/BCH recipient address: ${params.recipient}; no broadcast attempted.`);
      }
      return outcomeResult(await processBsvWithdrawal(exactParams));
    }
    if (net === "sol") {
      if (!SOL_ADDRESS_RE.test(params.recipient)) {
        return noBroadcast(`Invalid SOL recipient address: ${params.recipient}; no broadcast attempted.`);
      }
      return outcomeResult(await processSolWithdrawal(exactParams));
    }
    return noBroadcast(
      `Auto-processing not yet available for ${params.network.toUpperCase()} network; no broadcast attempted.`);
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    logger.warn({ err: msg, asset: params.asset, network: params.network, guardFired }, "withdrawal: auto-processing failed");
    if (!guardFired && !err?.txid) {
      return noBroadcast(`No broadcast attempted: ${msg}. Request queued for manual processing.`);
    }
    return {
      status: "processing",
      broadcastState: err?.txid ? "broadcast" : "uncertain",
      txid: err?.txid,
      note: `Auto-processing outcome uncertain after transmission guard: ${msg}. Reconcile on-chain before retrying or refunding.`,
    };
  }
}
