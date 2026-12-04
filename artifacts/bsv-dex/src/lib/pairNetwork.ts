/** Network selection is metadata-driven. A ticker is never a chain identity. */
export interface PairNetworkTarget {
  chainId: number;
  identity: string;
}

/** A changed wallet network must trigger a fresh read-only verification. */
export function pairNetworkAttemptKey(identity: string, observedChainId: number | null): string {
  return `${identity}:observed-chain:${observedChainId ?? "unknown"}`;
}

export function isDisconnectedPairNetworkSession(args: {
  enabled: boolean;
  pairSymbol: string;
  previous: { pairSymbol: string; walletAddress: string } | null;
  walletAddress: string | null;
  provider: string | null;
}): boolean {
  return args.enabled &&
    args.previous?.pairSymbol === args.pairSymbol &&
    args.previous.walletAddress.length > 0 &&
    !args.walletAddress &&
    args.provider === null;
}

export function parseProviderChainId(value: unknown): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
  try {
    const id = Number(BigInt(value));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch { return null; }
}

/** Map provider failures to safe guidance without exposing wallet/RPC error bodies. */
export function safePairNetworkFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("Reconnect the selected wallet account") ||
      message.includes("Invalid selected wallet account") ||
      message.includes("selected wallet account could not be verified")) {
    return "The active wallet session does not match the selected account. Reconnect that same account, then retry. Trading remains blocked.";
  }
  if (message.includes("selected wallet provider is unavailable")) {
    return "The wallet connector did not provide a live Ethereum session. Reconnect the wallet, then retry. Trading remains blocked.";
  }
  if (message.includes("wallet chain could not be verified")) {
    return "The wallet connector did not return a valid chain ID. Confirm Ethereum Mainnet in your wallet, then retry. Trading remains blocked.";
  }
  if (message.includes("Pair selection changed")) {
    return "The selected pair changed during verification. Retry the check for the current pair. Trading remains blocked.";
  }
  return "The wallet connector could not complete the read-only account/network check. Reconnect the selected wallet, then retry. Trading remains blocked.";
}

export function isVerifiedPairSupported(supportedPairs: unknown, symbol: string): boolean {
  const pair = symbol.trim().toUpperCase();
  if (!/^[A-Z0-9.]+\/[A-Z0-9.]+$/.test(pair) || !Array.isArray(supportedPairs)) return false;
  return supportedPairs.some(candidate =>
    typeof candidate === "string" && candidate.trim().toUpperCase() === pair,
  );
}

export function resolvePairNetwork(symbol: string, metadata: unknown): PairNetworkTarget | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = metadata as Record<string, unknown>;
  const pair = symbol.trim().toUpperCase();
  if (!/^[A-Z0-9.]+\/[A-Z0-9.]+$/.test(pair) ||
      value.available !== true ||
      !Number.isSafeInteger(value.chainId) || Number(value.chainId) <= 0 ||
      typeof value.address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value.address) ||
      /^0x0{40}$/i.test(value.address) ||
      !isVerifiedPairSupported(value.supportedPairs, pair)) return null;
  return { chainId: Number(value.chainId), identity: value.address.toLowerCase() };
}

/** Exchange source assets retain their canonical namespace and contract identity. */
export function resolveSourceNetwork(asset: { id?: string; chainRef?: string } | null | undefined): PairNetworkTarget | null {
  if (!asset?.id || !asset.chainRef) return null;
  const chain = /^eip155:([1-9]\d*)$/.exec(asset.chainRef);
  if (!chain || !asset.id.startsWith(`${asset.chainRef}/`)) return null;
  const reference = asset.id.slice(asset.chainRef.length + 1);
  if (!/^(?:slip44:\d+|erc20:0x[0-9a-fA-F]{40})$/.test(reference)) return null;
  const chainId = Number(chain[1]);
  return Number.isSafeInteger(chainId) && chainId > 0 ? { chainId, identity: asset.id.toLowerCase() } : null;
}

interface Connection {
  address?: string;
  isConnected: boolean;
  connectorId?: string;
}
interface Provider {
  request(args: { method: string }): Promise<unknown>;
}

/** Verify the selected account and report its live chain without changing it. */
export async function verifyWalletSession(args: {
  address: string;
  connection: () => Connection;
  provider: () => Promise<Provider>;
  verifyProviderAccount?: boolean;
  current: () => boolean;
}): Promise<number> {
  const initial = args.connection();
  const assertCurrent = () => {
    const account = args.connection();
    if (!args.current()) throw new Error("Pair selection changed. No further network request was made.");
    if (!account.isConnected || !initial.connectorId || account.connectorId !== initial.connectorId ||
        account.address?.toLowerCase() !== args.address.toLowerCase()) {
      throw new Error("Reconnect the selected wallet account before checking its network.");
    }
  };
  if (!/^0x[0-9a-fA-F]{40}$/.test(args.address)) throw new Error("Invalid selected wallet account.");
  assertCurrent();
  const provider = await args.provider();
  if (args.verifyProviderAccount) {
    let accounts: unknown;
    try {
      accounts = await provider.request({ method: "eth_accounts" });
    } catch {
      throw new Error("The selected wallet account could not be verified.");
    }
    assertCurrent();
    if (!Array.isArray(accounts) ||
        !accounts.some(account => typeof account === "string" &&
          account.toLowerCase() === args.address.toLowerCase())) {
      throw new Error("The selected wallet account could not be verified.");
    }
  }
  let chain: unknown;
  try {
    chain = await provider.request({ method: "eth_chainId" });
  } catch {
    throw new Error("The wallet chain could not be verified.");
  }
  assertCurrent();
  const chainId = parseProviderChainId(chain);
  if (!chainId) throw new Error("The wallet chain could not be verified.");
  return chainId;
}

/** Only the originating operation can release its signing guard. */
export function createWalletOperationGuard(changed: (count: number) => void) {
  const active = new Set<symbol>();
  return {
    get busy() { return active.size > 0; },
    update(id: symbol, busy: boolean) {
      if (busy) active.add(id);
      else active.delete(id);
      changed(active.size);
    },
  };
}
