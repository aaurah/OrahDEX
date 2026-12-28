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
import { getOrCreateEvmHotWallet } from "./exchangeHotWallet.js";
import { isVaultConfigured, vaultWithdraw } from "./orahVault.js";
import { logger } from "./logger.js";
import { BSV_NET } from "./bsvNetworkConfig.js";
import { spotGateDecision } from "./spotTradingFlags.mjs";

// DW-02: fresh halt recheck at the processor/broadcast boundary. Entry-point
// authorization can go stale while a withdrawal waits; never broadcast on it.
function assertWithdrawalsAllowed(): void {
  const gate = spotGateDecision("withdrawals", process.env);
  if (!gate.allowed) throw new Error(`Withdrawal broadcast refused: ${gate.code}.`);
}
import {
  getSolHotWallet,
  getSolBalance,
  getSolRecentBlockhash,
  buildAndSignSolTransfer,
  broadcastSolTx,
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

// ── EVM withdrawal ─────────────────────────────────────────────────────────────

async function processEvmWithdrawal(params: {
  asset:      string;
  amount:     string;
  recipient:  string;
  chainIdOverride?: number;
}): Promise<{ txid: string; explorer: string }> {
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
    assertWithdrawalsAllowed();
    try {
      const result = await vaultWithdraw({
        asset:     assetUp,
        amount:    params.amount,
        recipient: params.recipient,
        chainId,
      });
      logger.info({ txHash: result.txHash, vault: result.vault, asset: assetUp, chainId }, "EVM withdrawal via vault");
      return { txid: result.txHash, explorer: result.explorer };
    } catch (vaultErr: any) {
      // A provider error can happen after a broadcast. Never send the same
      // withdrawal from the hot wallet unless the vault result is proven not
      // to have moved funds.
      logger.error(
        { err: vaultErr?.message, asset: assetUp, chainId },
        "vault withdrawal failed or is uncertain; refusing hot-wallet fallback",
      );
      throw new Error(
        "Vault withdrawal failed or has an uncertain outcome. Reconcile on-chain before retrying.",
        { cause: vaultErr },
      );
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
    txHash = await walletClient.writeContract({
      address:      tokenInfo.address,
      abi:          ERC20_ABI,
      functionName: "transfer",
      args:         [params.recipient as Address, tokenAmount],
    });
  }

  // Wait for confirmation and reject reverts — same pattern as escrow.ts.
  // viem's waitForTransactionReceipt resolves for BOTH success and revert without
  // throwing, so callers must check receipt.status or a reverted withdrawal tx
  // would be marked "completed" even though funds were never moved.
  try {
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 60_000 });
    if (receipt.status === "reverted") {
      throw new Error(
        `EVM withdrawal transaction reverted on-chain — funds not moved. ` +
        `The hot wallet may have insufficient balance or gas. txHash: ${txHash}`,
      );
    }
  } catch (receiptErr: any) {
    const msg: string = receiptErr?.message ?? String(receiptErr);
    if (msg.includes("timed out") || receiptErr?.name === "WaitForTransactionReceiptTimeoutError") {
      // Timeout only: tx is broadcast and will likely confirm. Log and continue so
      // the withdrawal is still marked "completed" with the known txHash.
      logger.warn({ txHash }, "withdrawal: receipt polling timed out (tx broadcast, awaiting confirmation)");
    } else {
      // Revert or other error: re-throw so processWithdrawal catches it and keeps the
      // request in "pending" for admin review rather than falsely marking it "completed".
      throw receiptErr;
    }
  }

  const explorer = `${chain.explorer}/tx/${txHash}`;
  logger.info({ txHash, asset: params.asset, amount: params.amount, recipient: params.recipient, chainId }, "EVM withdrawal broadcast");
  return { txid: txHash, explorer };
}

// ── BSV/BCH withdrawal ─────────────────────────────────────────────────────────

async function processBsvWithdrawal(params: {
  asset:     string;
  amount:    string;
  recipient: string;
}): Promise<{ txid: string; explorer: string; arcTxid: string | null; arcStatus: string | null }> {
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

  assertWithdrawalsAllowed();
  const result = await buildAndBroadcastBsvTx(
    params.recipient,
    satoshis,
    wallet,
    balance.utxos,
    FEE,
  );

  const explorer = `${BSV_NET.explorer}/tx/${result.txid}`;

  logger.info({ txid: result.txid, arcStatus: result.arcStatus, asset: params.asset, amount: params.amount, recipient: params.recipient }, "BSV withdrawal broadcast");
  return { txid: result.txid, explorer, arcTxid: result.arcTxid, arcStatus: result.arcStatus };
}

// ── SOL withdrawal ─────────────────────────────────────────────────────────────

async function processSolWithdrawal(params: {
  asset:     string;
  amount:    string;
  recipient: string;
}): Promise<{ txid: string; explorer: string }> {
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

  assertWithdrawalsAllowed();
  const txid    = await broadcastSolTx(signedTx);
  const explorer = `https://solscan.io/tx/${txid}`;

  logger.info(
    { txid, asset: params.asset, amount: params.amount, recipient: params.recipient },
    "SOL withdrawal broadcast",
  );
  return { txid, explorer };
}

// ── Public entry point ─────────────────────────────────────────────────────────

export interface ProcessResult {
  status:    "completed" | "pending";
  txid?:     string;
  explorer?: string;
  note?:     string;
  arcTxid?:  string | null;
  arcStatus?: string | null;
}

/**
 * Attempts to process a withdrawal on-chain immediately.
 * Returns { status: "completed", txid } on success, or { status: "pending", note }
 * if the hot wallet is not configured or an error occurs.
 */
const EVM_ADDRESS_RE  = /^0x[0-9a-fA-F]{40}$/;
const BSV_ADDRESS_RE  = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$|^q[a-z0-9]{41,}$/;
const SOL_ADDRESS_RE  = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export async function processWithdrawal(params: {
  asset:     string;
  amount:    string;
  network:   string;    // "evm" | "bsv" | "bch" | "btc" | ...
  recipient: string;
}): Promise<ProcessResult> {
  const net = normalizeWithdrawalNetwork(params.network);

  if (!isSupportedWithdrawalAssetNetwork(params.asset, net)) {
    return {
      status: "pending",
      note: `Unsupported asset/network combination (${String(params.asset).toUpperCase()} on ${String(params.network).toUpperCase()}); no broadcast attempted.`,
    };
  }

  const normalizedAmount = normalizeWithdrawalAmount(params.asset, net, params.amount);
  if (!normalizedAmount) {
    return {
      status: "pending",
      note: `Invalid amount for ${String(params.asset).toUpperCase()} precision; no broadcast attempted.`,
    };
  }
  const exactParams = { ...params, amount: normalizedAmount.amount };
  const gate = spotGateDecision("withdrawals", process.env);
  if (!gate.allowed) {
    return { status: "pending", note: `Withdrawal processing halted (${gate.code}); no broadcast attempted.` };
  }

  try {
    // ── Legacy "evm" key — asset determines the chain ─────────────────────────
    if (net === "evm") {
      if (!EVM_ADDRESS_RE.test(params.recipient)) {
        throw new Error(`Invalid EVM recipient address: ${params.recipient}`);
      }
      const { txid, explorer } = await processEvmWithdrawal(exactParams);
      return { status: "completed", txid, explorer };
    }

    // ── Bridge-specific chain keys (base, arb, op, zksync, …) ────────────────
    const registryKey = BRIDGE_CHAIN_TO_REGISTRY[net];
    if (registryKey) {
      if (!EVM_ADDRESS_RE.test(params.recipient)) {
        throw new Error(`Invalid EVM recipient address for ${net}: ${params.recipient}`);
      }
      const chainCfg = EVM_REGISTRY[registryKey];
      if (!chainCfg) throw new Error(`No EVM registry config for key ${registryKey}`);
      const { txid, explorer } = await processEvmWithdrawal({ ...exactParams, chainIdOverride: chainCfg.id });
      return { status: "completed", txid, explorer };
    }

    if (net === "bsv-test") {
      if (!BSV_NET.isTestnet) {
        throw new Error("Refusing BSV testnet withdrawal while the server is configured for mainnet.");
      }
      if (!isBsvAddress(params.recipient, "test")) {
        throw new Error("Invalid BSV testnet recipient address.");
      }
      const result = await processBsvWithdrawal(exactParams);
      return { status: "completed", txid: result.txid, explorer: result.explorer, arcTxid: result.arcTxid, arcStatus: result.arcStatus };
    }

    if (net === "bsv" || net === "bch") {
      if (net === "bsv" && BSV_NET.isTestnet) {
        throw new Error("Refusing BSV mainnet withdrawal while the server is configured for testnet.");
      }
      if (!BSV_ADDRESS_RE.test(params.recipient)) {
        throw new Error(`Invalid BSV/BCH recipient address: ${params.recipient}`);
      }
      const result = await processBsvWithdrawal(exactParams);
      return { status: "completed", txid: result.txid, explorer: result.explorer, arcTxid: result.arcTxid, arcStatus: result.arcStatus };
    }

    if (net === "sol" || net === "solana") {
      if (!SOL_ADDRESS_RE.test(params.recipient)) {
        throw new Error(`Invalid SOL recipient address: ${params.recipient}`);
      }
      const { txid, explorer } = await processSolWithdrawal(exactParams);
      return { status: "completed", txid, explorer };
    }

    // Unsupported network — leave pending for manual processing
    return {
      status: "pending",
      note:   `Auto-processing not yet available for ${params.network.toUpperCase()} network. Request queued for manual processing.`,
    };
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    logger.warn({ err: msg, asset: params.asset, network: params.network }, "withdrawal: auto-processing failed — staying pending");
    return {
      status: "pending",
      note:   `Auto-processing failed: ${msg}. Request queued for manual processing.`,
    };
  }
}
