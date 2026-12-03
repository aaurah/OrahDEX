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

/** No raw-provider fallback, chain additions, signing, retries or transactions. */
export async function verifyPairNetwork(args: {
  address: string;
  chainId: number;
  connection: () => Connection;
  provider: () => Promise<Provider>;
  switchChain: (chainId: number) => Promise<unknown>;
  blocked: () => boolean;
  current: () => boolean;
}): Promise<number> {
  const initial = args.connection();
  const assertCurrent = () => {
    const account = args.connection();
    if (!args.current()) throw new Error("Pair selection changed. No further network request was made.");
    if (!account.isConnected || !initial.connectorId || account.connectorId !== initial.connectorId ||
        account.address?.toLowerCase() !== args.address.toLowerCase()) {
      throw new Error("Reconnect the selected Reown account before switching networks.");
    }
  };
  const inspect = async () => {
    assertCurrent();
    const provider = await args.provider();
    const chain = await provider.request({ method: "eth_chainId" });
    const accounts = await provider.request({ method: "eth_accounts" });
    assertCurrent();
    if (typeof chain !== "string" || !/^0x[0-9a-f]+$/i.test(chain) ||
        !Array.isArray(accounts) ||
        !accounts.some(account => typeof account === "string" && account.toLowerCase() === args.address.toLowerCase())) {
      throw new Error("The wallet account or network could not be verified.");
    }
    return BigInt(chain);
  };
  if (!Number.isSafeInteger(args.chainId) || args.chainId <= 0) throw new Error("Unsupported pair network.");
  const before = await inspect();
  if (before !== BigInt(args.chainId)) {
    if (args.blocked()) throw new Error("Finish the pending wallet operation before switching networks.");
    assertCurrent();
    await args.switchChain(args.chainId);
  }
  const after = await inspect();
  if (after !== BigInt(args.chainId)) {
    throw new Error("The wallet has not confirmed the pair's network. Trading remains blocked.");
  }
  return Number(after);
}

/** Serialize network prompts across desktop/mobile mounts; never retry a pending request. */
export function createPairNetworkQueue() {
  let busy = false;
  return {
    get busy() { return busy; },
    async run<T>(request: () => Promise<T>): Promise<T> {
      if (busy) throw new Error("Another wallet network request is still pending.");
      busy = true;
      try { return await request(); }
      finally { busy = false; }
    },
  };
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
