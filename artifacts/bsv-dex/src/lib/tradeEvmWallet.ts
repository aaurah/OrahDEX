import { useWalletStore } from "@/store/useWalletStore";

export const TRADE_EVM_WALLET_IDS = [
  "metamask",
  "rabby",
  "trust",
  "uniswap",
  "walletconnect",
] as const;

export type TradeEvmWalletId = typeof TRADE_EVM_WALLET_IDS[number];

export interface TradeEvmProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  session?: unknown;
  connect?: (options?: { chains?: number[] }) => Promise<void>;
  disconnect?: () => Promise<void>;
}

type WalletConnectProvider = TradeEvmProvider & {
  session?: unknown;
  connect(options?: { chains?: number[] }): Promise<void>;
  disconnect(): Promise<void>;
};

let walletConnectProvider: WalletConnectProvider | null = null;
let activeProvider: { id: TradeEvmWalletId; provider: TradeEvmProvider } | null = null;
let providerListeners: {
  provider: TradeEvmProvider;
  accountsChanged: (...args: unknown[]) => void;
  chainChanged: (...args: unknown[]) => void;
  disconnect: (...args: unknown[]) => void;
} | null = null;

export function isTradeEvmWalletId(value: string | null | undefined): value is TradeEvmWalletId {
  return TRADE_EVM_WALLET_IDS.includes(value as TradeEvmWalletId);
}

function parseChainId(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
  const parsed = Number(BigInt(value));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isAddress(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value);
}

function resolveInjectedProvider(id: Exclude<TradeEvmWalletId, "walletconnect">): TradeEvmProvider | null {
  if (typeof window === "undefined") return null;
  const scope = window as Window & Record<string, any>;
  const ethereum = scope.ethereum;
  const candidates: any[] = [
    ...(Array.isArray(ethereum?.providers) ? ethereum.providers : []),
    ...(ethereum ? [ethereum] : []),
    scope.rabby,
    scope.trustwallet,
    scope.trustWallet,
    scope.uniswapWallet,
    scope.uniswap,
  ].filter(Boolean);

  const matches: Record<typeof id, (provider: any) => boolean> = {
    metamask: provider => provider.isMetaMask === true && provider.isRabby !== true &&
      provider.isTrust !== true && provider.isUniswapWallet !== true,
    rabby: provider => provider.isRabby === true,
    trust: provider => provider.isTrust === true || provider.isTrustWallet === true,
    uniswap: provider => provider.isUniswap === true || provider.isUniswapWallet === true ||
      provider.isUniswapWalletExtension === true,
  };
  const provider = candidates.find(candidate => typeof candidate.request === "function" && matches[id](candidate));
  return provider ?? null;
}

function detachActiveProvider() {
  if (providerListeners) {
    const { provider, accountsChanged, chainChanged, disconnect } = providerListeners;
    provider.removeListener?.("accountsChanged", accountsChanged);
    provider.removeListener?.("chainChanged", chainChanged);
    provider.removeListener?.("disconnect", disconnect);
  }
  providerListeners = null;
  activeProvider = null;
}

function activateProvider(id: TradeEvmWalletId, provider: TradeEvmProvider, address: string, chainId: number | null) {
  detachActiveProvider();
  activeProvider = { id, provider };
  const store = useWalletStore.getState();
  store.connect({ address, provider: id, network: "evm", chainId: chainId ?? undefined });

  const accountsChanged = (...args: unknown[]) => {
    const accounts = args[0];
    if (useWalletStore.getState().provider !== id) return;
    const nextAddress = Array.isArray(accounts) ? accounts.find(isAddress) : null;
    if (!nextAddress) {
      useWalletStore.getState().disconnect();
      detachActiveProvider();
      return;
    }
    const currentChainId = useWalletStore.getState().chainId ?? undefined;
    useWalletStore.getState().connect({
      address: nextAddress,
      provider: id,
      network: "evm",
      chainId: currentChainId,
    });
  };
  const chainChanged = (...args: unknown[]) => {
    const nextChainId = parseChainId(args[0]);
    const wallet = useWalletStore.getState();
    if (wallet.provider === id && wallet.address && nextChainId) wallet.switchChain(nextChainId);
  };
  const disconnect = () => {
    if (useWalletStore.getState().provider === id) useWalletStore.getState().disconnect();
    detachActiveProvider();
  };

  provider.on?.("accountsChanged", accountsChanged);
  provider.on?.("chainChanged", chainChanged);
  provider.on?.("disconnect", disconnect);
  providerListeners = { provider, accountsChanged, chainChanged, disconnect };
}

async function readConnectedAccount(provider: TradeEvmProvider) {
  const [accounts, rawChain] = await Promise.all([
    provider.request({ method: "eth_accounts" }),
    provider.request({ method: "eth_chainId" }),
  ]);
  if (!Array.isArray(accounts) || !accounts.some(isAddress)) {
    throw new Error("The wallet did not return a connected Ethereum account.");
  }
  return {
    address: accounts.find(isAddress)!,
    chainId: parseChainId(rawChain),
  };
}

export async function connectTradeInjectedWallet(
  id: Exclude<TradeEvmWalletId, "walletconnect">,
): Promise<{ address: string; chainId: number | null }> {
  const provider = resolveInjectedProvider(id);
  if (!provider) {
    throw new Error(`No ${id} wallet was detected in this browser. Open OrahDEX inside that wallet or use WalletConnect QR.`);
  }
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const address = Array.isArray(accounts) ? accounts.find(isAddress) : null;
  if (!address) throw new Error("The wallet did not return an Ethereum account.");
  const chainId = parseChainId(await provider.request({ method: "eth_chainId" }));
  activateProvider(id, provider, address, chainId);
  return { address, chainId };
}

async function createWalletConnectProvider(): Promise<WalletConnectProvider> {
  if (walletConnectProvider) return walletConnectProvider;
  const { EthereumProvider } = await import("@walletconnect/ethereum-provider");
  const projectId = import.meta.env.VITE_REOWN_PROJECT_ID || "04663615251cf13fb1b043d754e7a17f";
  walletConnectProvider = await EthereumProvider.init({
    projectId,
    chains: [1],
    showQrModal: false,
    methods: ["eth_sendTransaction", "personal_sign", "eth_accounts", "eth_requestAccounts"],
    events: ["chainChanged", "accountsChanged"],
    metadata: {
      name: "OrahDEX Trade",
      description: "Connect an EVM wallet to place Ethereum escrow orders.",
      url: typeof window !== "undefined" ? window.location.origin : "https://orahdex.com",
      icons: ["https://orahdex.com/orah-icon.png"],
    },
  });
  return walletConnectProvider;
}

export async function connectTradeWalletConnect(
  onUri: (uri: string) => void,
): Promise<{ address: string; chainId: number | null }> {
  const provider = await createWalletConnectProvider();
  const handleUri = (...args: unknown[]) => {
    if (typeof args[0] === "string") onUri(args[0]);
  };
  provider.on?.("display_uri", handleUri);
  try {
    if (!provider.session) await provider.connect({ chains: [1] });
    const { address, chainId } = await readConnectedAccount(provider);
    activateProvider("walletconnect", provider, address, chainId);
    return { address, chainId };
  } finally {
    provider.removeListener?.("display_uri", handleUri);
  }
}

export async function cancelTradeWalletConnect(): Promise<void> {
  const provider = walletConnectProvider;
  if (!provider) return;
  walletConnectProvider = null;
  if (activeProvider?.id === "walletconnect") detachActiveProvider();
  try { await provider.disconnect(); } catch { /* best-effort cancellation of an unapproved pairing */ }
}

export async function getTradeEvmProvider(id: string | null | undefined): Promise<TradeEvmProvider | null> {
  if (!isTradeEvmWalletId(id)) return null;
  if (id === "walletconnect") {
    const provider = await createWalletConnectProvider();
    return provider.session ? provider : null;
  }
  const active = activeProvider;
  if (active?.id === id) return active.provider;
  return resolveInjectedProvider(id);
}
