import { CANONICAL_ASSETS, type CanonicalAsset } from "./universalLiquidity.js";
import { TOKEN_REGISTRY, NATIVE_SYMBOLS } from "./tokenRegistry.js";

export interface RouteCatalogAsset extends CanonicalAsset {
  identityStatus: "configured";
  settlementVerified: false;
  /** Registry config is not on-chain authenticity evidence (CT-08). */
  requiresOnChainVerification: true;
  /** Same chain+contract aliases share one asset/balance identity. */
  aliases: string[];
}

/** Registry coverage is discoverability, not evidence of deployed settlement.
 * Keep one identity per chain/contract and exclude contradictory decimals. */
export function mergeRouteAssets(
  canonical: CanonicalAsset[],
  tokens: typeof TOKEN_REGISTRY,
  nativeSymbols: typeof NATIVE_SYMBOLS,
): RouteCatalogAsset[] {
  const assets = new Map<string, RouteCatalogAsset>();
  const rejected = new Set<string>();
  const add = (asset: CanonicalAsset) => {
    if (!Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 30
      || !asset.id.startsWith(`${asset.chainRef}/`) || rejected.has(asset.id)) return;
    const previous = assets.get(asset.id);
    if (previous && previous.decimals !== asset.decimals) {
      assets.delete(asset.id);
      rejected.add(asset.id);
      return;
    }
    if (!previous) {
      assets.set(asset.id, { ...asset, identityStatus: "configured", settlementVerified: false,
        requiresOnChainVerification: true, aliases: [asset.symbol] });
    } else if (!previous.aliases.includes(asset.symbol)) {
      previous.aliases.push(asset.symbol);
    }
  };
  for (const asset of canonical) add(asset);
  for (const [rawChainId, entries] of Object.entries(tokens)) {
    const chainId = Number(rawChainId);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) continue;
    const chainRef = `eip155:${chainId}`;
    for (const [symbol, info] of Object.entries(entries)) {
      if (!/^0x[0-9a-f]{40}$/i.test(info.address) || /^0x0{40}$/i.test(info.address)) continue;
      add({
        id: `${chainRef}/erc20:${info.address.toLowerCase()}`,
        chainRef, symbol, name: symbol, decimals: info.decimals,
        tokenAddress: info.address,
        displayNetwork: `EVM chain ${chainId}`,
        legacyNetworkAliases: [], providerIds: {},
      });
    }
  }
  // Native ETH is not the token named ETH deployed on BNB, and wrapped BTC is
  // never interchangeable with a Bitcoin UTXO.
  const coinTypes: Record<string, number> = { ETH: 60, BNB: 714, MATIC: 966, POL: 966, AVAX: 9000 };
  for (const [rawChainId, symbol] of Object.entries(nativeSymbols)) {
    const chainId = Number(rawChainId);
    const coinType = coinTypes[symbol];
    if (!Number.isSafeInteger(chainId) || chainId <= 0 || coinType == null) continue;
    const chainRef = `eip155:${chainId}`;
    if ([...assets.values()].some(asset => asset.chainRef === chainRef && !asset.tokenAddress && asset.symbol === symbol)) continue;
    add({
      id: `${chainRef}/slip44:${coinType}`, chainRef, symbol, name: symbol,
      decimals: 18, displayNetwork: `EVM chain ${chainId}`,
      legacyNetworkAliases: [], providerIds: {},
    });
  }
  return [...assets.values()].sort((a, b) => a.symbol.localeCompare(b.symbol) || a.id.localeCompare(b.id));
}

export function getRouteCatalog(): RouteCatalogAsset[] {
  return mergeRouteAssets(CANONICAL_ASSETS, TOKEN_REGISTRY, NATIVE_SYMBOLS);
}

export function sameRouteAsset(asset: Pick<CanonicalAsset, "chainRef" | "tokenAddress" | "decimals" | "symbol">,
  verified: { symbol: string; address: string | null; decimals: number } | null): boolean {
  return Boolean(verified && asset.chainRef === "eip155:1" && asset.decimals === verified.decimals
    && asset.symbol.toUpperCase() === verified.symbol.toUpperCase()
    && (asset.tokenAddress?.toLowerCase() ?? null) === (verified.address?.toLowerCase() ?? null));
}

/**
 * Settlement eligibility requires an independently verified identity
 * (issuer/bytecode/decimals/proxy checks done by the operator process)
 * matching chain, contract and decimals exactly. Configured registry
 * presence, symbol, catalog listing or price never suffice.
 */
export function settlementEligible(
  asset: Pick<RouteCatalogAsset, "id" | "chainRef" | "tokenAddress" | "decimals">,
  verified: ReadonlySet<string>,
): boolean {
  if (!asset.tokenAddress) return verified.has(asset.id);
  return verified.has(`${asset.chainRef}/erc20:${asset.tokenAddress.toLowerCase()}:${asset.decimals}`);
}
