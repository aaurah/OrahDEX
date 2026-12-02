import { useEffect, useState } from "react";
import { getAssetNativeChain } from "@/lib/crossChain";
import { useWalletStore } from "@/store/useWalletStore";
import { useTronBalances } from "@/hooks/useTronBalances";
import {
  fetchBchNative,
  fetchBtcNative,
  fetchDogeNative,
  fetchLtcNative,
  fetchSolNative,
  fetchTrxNative,
  fetchXrpNative,
} from "@/hooks/useHybridBalance";
import { fetchBsvBalance } from "@/hooks/useBsvBalance";

type NativeFamily = "bsv" | "btc" | "bch" | "solana" | "tron" | "ripple" | "litecoin" | "dogecoin";

type BalanceRequest = {
  symbol: string;
  family: NativeFamily;
  address: string;
  testnet: boolean;
};

const FAMILY_BY_CHAIN: Record<string, NativeFamily> = {
  bsv: "bsv",
  bitcoin: "btc",
  "bitcoin-cash": "bch",
  solana: "solana",
  tron: "tron",
  ripple: "ripple",
  litecoin: "litecoin",
  dogecoin: "dogecoin",
};

const NETWORK_BY_FAMILY: Record<NativeFamily, string> = {
  bsv: "bsv",
  btc: "btc",
  bch: "bch",
  solana: "sol",
  tron: "tron",
  ripple: "xrp",
  litecoin: "ltc",
  dogecoin: "doge",
};

/**
 * Reads native balances for the market's non-EVM assets from their own linked
 * wallet addresses. These are display-only; order eligibility remains governed
 * by the verified settlement route in the trade form.
 */
export function useTradeWalletBalances(symbols: string[], refreshMs = 90_000) {
  const {
    address,
    network,
    networkConnections,
    internalBsvAddress,
    internalBtcAddress,
    internalBchAddress,
    internalSolAddress,
    internalTronAddress,
    internalXrpAddress,
    internalLtcAddress,
    internalDogeAddress,
  } = useWalletStore();
  const [balances, setBalances] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);

  const internalAddresses: Record<NativeFamily, string | null> = {
    bsv: internalBsvAddress,
    btc: internalBtcAddress,
    bch: internalBchAddress,
    solana: internalSolAddress,
    tron: internalTronAddress,
    ripple: internalXrpAddress,
    litecoin: internalLtcAddress,
    dogecoin: internalDogeAddress,
  };

  const normalizedSymbols = Array.from(new Set(symbols.map((symbol) => symbol.trim().toUpperCase())));
  const tronAddress = networkConnections?.tron?.address
    ?? (network === "tron" ? address : null)
    ?? internalTronAddress;
  const hasTronAsset = normalizedSymbols.some((symbol) =>
    FAMILY_BY_CHAIN[getAssetNativeChain(symbol)] === "tron" ||
    (network === "tron" && ["USDT", "BTT", "WIN", "JST"].includes(symbol)),
  );
  const { balances: tronTokenBalances, loading: tronBalancesLoading } =
    useTronBalances(hasTronAsset ? tronAddress : null);

  const requests = normalizedSymbols
    .flatMap((symbol): BalanceRequest[] => {
      const family = FAMILY_BY_CHAIN[getAssetNativeChain(symbol)];
      if (!family) return [];

      const walletNetwork = NETWORK_BY_FAMILY[family];
      const isBsvTestnet = family === "bsv" && network === "bsv-test";
      const linkedAddress = isBsvTestnet
        ? networkConnections?.["bsv-test"]?.address
        : networkConnections?.[walletNetwork as keyof typeof networkConnections]?.address;
      const activeAddress = network === walletNetwork || isBsvTestnet ? address : null;
      const selectedAddress = linkedAddress ?? activeAddress ?? internalAddresses[family];
      if (!selectedAddress) return [];

      return [{ symbol, family, address: selectedAddress, testnet: isBsvTestnet }];
    });
  const requestKey = JSON.stringify(requests);

  useEffect(() => {
    const currentRequests = JSON.parse(requestKey) as BalanceRequest[];
    let alive = true;

    if (!currentRequests.length) {
      setBalances({});
      setLoading(false);
      return;
    }

    setBalances({});
    setLoading(true);

    const readBalance = async (request: BalanceRequest): Promise<number> => {
      switch (request.family) {
        case "bsv":
          return (await fetchBsvBalance(
            request.address,
            request.testnet ? "bsv-test" : "bsv",
          ))?.balance ?? 0;
        case "btc": return fetchBtcNative(request.address);
        case "bch": return fetchBchNative(request.address);
        case "solana": return fetchSolNative(request.address);
        case "tron": return fetchTrxNative(request.address);
        case "ripple": return fetchXrpNative(request.address);
        case "litecoin": return fetchLtcNative(request.address);
        case "dogecoin": return fetchDogeNative(request.address);
      }
    };

    const load = async () => {
      const results = await Promise.all(currentRequests.map(async (request) => {
        try {
          return [request.symbol, await readBalance(request)] as const;
        } catch {
          return [request.symbol, 0] as const;
        }
      }));
      if (!alive) return;
      setBalances(Object.fromEntries(results));
      setLoading(false);
    };

    void load();
    const timer = window.setInterval(() => void load(), refreshMs);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [requestKey, refreshMs]);

  const allBalances = { ...balances };
  for (const token of tronTokenBalances) {
    if (normalizedSymbols.includes(token.symbol.toUpperCase())) {
      allBalances[token.symbol.toUpperCase()] = token.amount;
    }
  }

  return { balances: allBalances, loading: loading || tronBalancesLoading };
}
