/**
 * OrahDEX — WalletConnect Web3Wallet singleton
 * Enables Orah Wallet to connect TO any web3 dApp that supports WalletConnect v2.
 * Usage: the user copies/scans a WC URI from a dApp → paste here → approve.
 */
import { Core } from "@walletconnect/core";
import { Web3Wallet, type IWeb3Wallet } from "@walletconnect/web3wallet";
import { buildApprovedNamespaces, getSdkError } from "@walletconnect/utils";
import { createWalletRequestReview } from "./walletRequestReview.mjs";

export { buildApprovedNamespaces, getSdkError };

/** Build a JSON-RPC 2.0 error response (mimics WC's formatJsonRpcError). */
export function formatJsonRpcError(id: number, error: { code: number; message: string } | string) {
  const err = typeof error === "string"
    ? { code: -32000, message: error }
    : error;
  return { id, jsonrpc: "2.0" as const, error: err };
}

// The EVM chains Orah Wallet exposes to connected dApps
export const SUPPORTED_EIP155_CHAINS = [
  "eip155:1",    // Ethereum
  "eip155:56",   // BNB Chain
  "eip155:137",  // Polygon
  "eip155:42161",// Arbitrum
  "eip155:10",   // Optimism
  "eip155:8453", // Base
  "eip155:43114",// Avalanche
  "eip155:59144",// Linea
];

export const SUPPORTED_METHODS = [
  "eth_sendTransaction",
  "personal_sign",
  "eth_signTypedData_v4",
];

export const SUPPORTED_EVENTS = ["accountsChanged", "chainChanged"];

let _instance: IWeb3Wallet | null = null;
let _initPromise: Promise<IWeb3Wallet> | null = null;

export async function getWeb3Wallet(projectId: string): Promise<IWeb3Wallet> {
  if (_instance) return _instance;
  if (_initPromise) return _initPromise;

  _initPromise = (async () => {
    const core = new Core({
      projectId,
      relayUrl: "wss://relay.walletconnect.com",
      logger: "silent",
    });

    const wallet = await Web3Wallet.init({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      core: core as any,
      metadata: {
        name: "Orah Wallet",
        description: "OrahDEX Multi-Chain HD Wallet — connect to any web3 app",
        url: "https://orahdex.com",
        icons: ["https://orahdex.com/orah-icon.png"],
      },
    });

    _instance = wallet;
    return wallet;
  })();

  return _initPromise;
}

export function resetWeb3WalletSingleton() {
  _instance = null;
  _initPromise = null;
}

/**
 * Build the eip155 namespace accounts array from the user's EVM address,
 * covering every supported chain.
 */
export function buildEip155Accounts(evmAddress: string): string[] {
  return SUPPORTED_EIP155_CHAINS.map(chain => `${chain}:${evmAddress}`);
}

/**
 * Sign a request using window.ethereum (the currently injected provider).
 * Falls back gracefully if unavailable.
 */
export async function signWithInjected(
  method: string,
  params: unknown[],
  expectedAccount: string,
  expectedChainId: string,
): Promise<unknown> {
  const eth = (window as any).ethereum;
  if (!eth) throw new Error("No injected provider — connect an EVM wallet first");
  const review = createWalletRequestReview(method, params, expectedAccount, expectedChainId);
  if (!review.valid) throw new Error(review.warning ?? "The wallet request could not be verified.");
  const [accounts, chain] = await Promise.all([
    eth.request({ method: "eth_accounts" }),
    eth.request({ method: "eth_chainId" }),
  ]);
  const activeAccount = Array.isArray(accounts)
    ? accounts.find((item) => typeof item === "string" && item.toLowerCase() === expectedAccount.toLowerCase())
    : null;
  if (typeof activeAccount !== "string") {
    throw new Error("The injected wallet account changed. Reconnect and review the request again.");
  }
  const activeChain = typeof chain === "string" ? chain.toLowerCase() : "";
  const expected = Number(expectedChainId.replace(/^eip155:/, ""));
  const actual = Number(activeChain.startsWith("0x") ? BigInt(activeChain) : activeChain);
  if (!Number.isSafeInteger(expected) || actual !== expected) {
    throw new Error("The injected wallet network changed. Reconnect and review the request again.");
  }
  return eth.request({ method, params });
}
