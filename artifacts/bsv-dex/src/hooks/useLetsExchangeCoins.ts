/**
 * useLetsExchangeCoins — singleton hook that loads the canonical catalog
 * once (FE-R08: LetsExchange closed and its currencies endpoint returns
 * 410, so the frontend must not depend on it; SimpleSwap catalog carries
 * canonical assetId = provider ticker + network + contract).
 * Export name kept for call-site compatibility.
 */

import { useState, useEffect, useCallback } from "react";
import { API_BASE } from "@/lib/api";

export interface LeCoin {
  assetId?: string;
  providerTicker?: string;
  contractAddress?: string | null;
  identityStatus?: string;
  settlementVerified?: boolean;
  provider?: string;
  symbol: string;
  name: string;
  network: string | null;
  networkName: string | null;
  image: string | null;
  hasExtraId: boolean;
  minAmount: string | null;
  maxAmount: string | null;
}

// Module-level cache so multiple hook instances share one authoritative server response.
let coinsCache: LeCoin[] | null = null;
let fetchPromise: Promise<LeCoin[]> | null = null;
const isLiveCatalog = (items: LeCoin[]) => items.some(coin => !!coin.network);

// Preferred network priority — used to pick the "primary" network for a symbol
const NETWORK_PRIORITY: Record<string, number> = {
  BTC: 100, ETH: 100, BSV: 100, BNB: 95, SOL: 95, TRX: 90,
  TRC20: 88, ERC20: 85, BEP20: 83, ARBITRUM: 80, BASE: 78, OP: 75,
  POLYGON: 72, AVAX: 70,
};

function bestNetwork(symbol: string, candidates: LeCoin[]): LeCoin | null {
  if (!candidates.length) return null;
  // Prefer native network matching the symbol itself
  const native = candidates.find(c => c.network === symbol);
  if (native) return native;
  // Otherwise sort by NETWORK_PRIORITY
  return [...candidates].sort((a, b) => {
    const pa = NETWORK_PRIORITY[a.network ?? ""] ?? 0;
    const pb = NETWORK_PRIORITY[b.network ?? ""] ?? 0;
    return pb - pa;
  })[0];
}

async function fetchCoins(): Promise<LeCoin[]> {
  const r = await fetch(`${API_BASE}/simpleswap/currencies`);
  if (!r.ok) return [];
  const d = await r.json();
  return Array.isArray(d) ? d : [];
}

export function useLetsExchangeCoins() {
  // Only use the module-level cache when it has real data — never treat [] as valid
  const validCache = coinsCache && coinsCache.length > 0 ? coinsCache : null;
  const [coins, setCoins] = useState<LeCoin[]>(validCache ?? []);
  const [loading, setLoading] = useState(!validCache);

  useEffect(() => {
    // Re-check on every mount: if cache has live data, use it immediately
    if (coinsCache && isLiveCatalog(coinsCache)) {
      setCoins(coinsCache); setLoading(false); return;
    }
    if (!fetchPromise) {
      fetchPromise = fetchCoins().then(c => {
        if (isLiveCatalog(c)) coinsCache = c;
        fetchPromise = null;
        return c;
      }).catch(() => { fetchPromise = null; return [] as LeCoin[]; });
    }
    let cancelled = false;
    fetchPromise.then(c => {
      if (cancelled) return;
      setCoins(c);
      setLoading(false);
      if (c.length > 0 && !isLiveCatalog(c)) {
        setTimeout(() => {
          if (cancelled) return;
          fetchCoins().then(fresh => {
            if (!cancelled && isLiveCatalog(fresh)) {
              coinsCache = fresh;
              setCoins(fresh);
            }
          }).catch(() => {});
        }, 5000);
      }
    });
    return () => { cancelled = true; };
  }, []);

  /** Return the primary LeCoin entry for a given symbol (best network), or null. */
  const getCoin = useCallback((symbol: string): LeCoin | null => {
    const candidates = coins.filter(c => c.symbol === symbol.toUpperCase());
    return bestNetwork(symbol.toUpperCase(), candidates);
  }, [coins]);

  /** Exact canonical-asset lookup; same-symbol assets stay distinct. */
  const getCoinByAssetId = useCallback((assetId: string): LeCoin | null => {
    return coins.find(c => c.assetId === assetId) ?? null;
  }, [coins]);

  /** Check if a symbol is present in the canonical catalog. */
  const isLECoin = useCallback((symbol: string): boolean => {
    return coins.some(c => c.symbol === symbol.toUpperCase());
  }, [coins]);

  const uniqueSymbols: string[] = [...new Set(coins.map(c => c.symbol))];
  const uniqueAssetIds: string[] = [...new Set(coins.map(c => c.assetId).filter(Boolean) as string[])];

  return { coins, loading, getCoin, getCoinByAssetId, isLECoin, uniqueSymbols, uniqueAssetIds };
}
