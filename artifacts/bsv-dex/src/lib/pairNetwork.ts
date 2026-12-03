/** Network selection is metadata-driven. A ticker is never a chain identity. */
export interface PairNetworkTarget {
  chainId: number;
  identity: string;
}

/** A changed wallet network must trigger a fresh read-only verification. */
export function pairNetworkAttemptKey(identity: string, observedChainId: number | null): string {
  return `${identity}:observed-chain:${observedChainId ?? "unknown"}`;
}

export function parseProviderChainId(value: unknown): number | null {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) return null;
  try {
    const id = Number(BigInt(value));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch { return null; }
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

export function describeUnavailablePairRoute(metadata: unknown): { label: string; message: string } | null {
  if (!metadata || typeof metadata !== "object") return null;
  const value = metadata as Record<string, unknown>;
  if (value.available !== false || value.chainId !== 1) return null;
  return {
    label: "Ethereum route unavailable",
    message: "Ethereum wallet-orderbook trading is currently unavailable. Server-side route enablement or escrow relayer readiness has not passed. OrahDEX did not switch networks; trading remains blocked.",
  };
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
  const [chain, accounts] = await Promise.all([
    provider.request({ method: "eth_chainId" }),
    provider.request({ method: "eth_accounts" }),
  ]);
  assertCurrent();
  const chainId = parseProviderChainId(chain);
  if (!chainId ||
      !Array.isArray(accounts) ||
      !accounts.some(account => typeof account === "string" && account.toLowerCase() === args.address.toLowerCase())) {
    throw new Error("The wallet account or network could not be verified.");
  }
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
