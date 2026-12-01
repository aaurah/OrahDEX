import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "@/lib/api";
import { parsePercentChange } from "@/lib/marketChange";
import { isVerifiedMarketDataSource, useVisibleMarketTicker } from "@/components/markets/MarketChangeValue";

export type CoinMarketData = {
  priceUsd: number | null;
  change24h: number | null;
  marketCap?: number | null;
  volume24h?: number | null;
  high24h?: number | null;
  low24h?: number | null;
  priceSource?: "ticker" | "cg" | "le" | "dexpaprika" | "dexscreener" | "freecryptoapi";
  changeSource?: "ticker" | "cg" | "le" | "dexpaprika" | "dexscreener" | "freecryptoapi";
};

function normalizeCoinName(value: unknown): string {
  return String(value ?? "").toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9]/g, "");
}

function positiveStat(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function CoinPriceValue({
  symbol,
  name,
  priceSource,
  allowFreeCryptoFallback,
  price,
  changeMissing,
  currencySymbol,
  formatPrice,
  onResolved,
}: {
  symbol: string;
  name: string;
  priceSource?: CoinMarketData["priceSource"] | null;
  allowFreeCryptoFallback: boolean;
  price: number;
  changeMissing: boolean;
  currencySymbol: string;
  formatPrice: (priceUsd: number) => string;
  onResolved: (symbol: string, name: string, data: CoinMarketData) => void;
}) {
  const normalizedSymbol = symbol.trim().toUpperCase();
  const normalizedName = String(name ?? "").trim();
  const pairSymbol = `${normalizedSymbol}/USDT`;
  const { ref, data: ticker, visible, isFetching: tickerFetching } =
    useVisibleMarketTicker<HTMLTableCellElement>(pairSymbol);

  const tickerMatchesPair = String(ticker?.symbol ?? "").toUpperCase() === pairSymbol;
  const tickerHasVerifiedSource = tickerMatchesPair && isVerifiedMarketDataSource(ticker?.priceChangeSource);
  const rawTickerPrice = tickerMatchesPair ? Number(ticker?.lastPrice) : 0;
  const tickerPrice = tickerHasVerifiedSource && Number.isFinite(rawTickerPrice) && rawTickerPrice > 0
    ? rawTickerPrice
    : null;
  const parsedTickerChange = tickerHasVerifiedSource
    ? parsePercentChange(ticker?.priceChangePercent, ticker?.priceChangePercent24h)
    : null;
  const tickerChange = parsedTickerChange;

  const { data: liveData, isFetching, isFetched: liveDataFetched } = useQuery<CoinMarketData | null>({
    queryKey: ["coin-market-detail", normalizedSymbol, normalizeCoinName(normalizedName)],
    queryFn: async () => {
      const response = await fetch(
        `${API_BASE}/coins/${encodeURIComponent(normalizedSymbol)}/detail?name=${encodeURIComponent(normalizedName)}`,
      );
      if (!response.ok) return null;
      const detail = await response.json();
      if (
        detail?._source !== "coingecko" ||
        String(detail.symbol ?? "").toUpperCase() !== normalizedSymbol ||
        normalizeCoinName(detail.name) !== normalizeCoinName(normalizedName)
      ) return null;
      const rawPrice = detail.priceUsd;
      const priceUsd = rawPrice !== null && rawPrice !== undefined && rawPrice !== ""
        ? Number(rawPrice)
        : null;
      const rawChange = detail.priceChange24h;
      const change24h = rawChange !== null && rawChange !== undefined && rawChange !== ""
        ? Number(rawChange)
        : null;
      const normalizedPrice = priceUsd !== null && Number.isFinite(priceUsd) && priceUsd > 0
        ? priceUsd
        : null;
      const normalizedChange = change24h !== null && Number.isFinite(change24h)
        ? change24h
        : null;
      return normalizedPrice === null && normalizedChange === null
        ? null
        : {
            priceUsd: normalizedPrice,
            change24h: normalizedChange,
            marketCap: positiveStat(detail.marketCap),
            volume24h: positiveStat(detail.totalVolume),
            priceSource: normalizedPrice === null ? undefined : "cg",
            changeSource: normalizedChange === null ? undefined : "cg",
          };
    },
    enabled: visible && !tickerFetching && tickerPrice === null &&
      (price <= 0 || changeMissing) && Boolean(normalizedSymbol),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const {
    data: dexPaprikaData,
    isFetching: dexPaprikaFetching,
    isFetched: dexPaprikaFetched,
  } = useQuery<CoinMarketData | null>({
    queryKey: ["coin-market-dexpaprika", normalizedSymbol, normalizedName],
    queryFn: async () => {
      const response = await fetch(
        `${API_BASE}/coins/${encodeURIComponent(normalizedSymbol)}/dexpaprika?name=${encodeURIComponent(normalizedName)}`,
      );
      if (!response.ok) return null;
      const data = await response.json();
      const priceUsd = Number(data?.priceUsd);
      const rawChange = data?.change24h;
      const change24h = rawChange === null || rawChange === undefined ? null : Number(rawChange);
      return {
        priceUsd: Number.isFinite(priceUsd) && priceUsd > 0 ? priceUsd : null,
        change24h: change24h !== null && Number.isFinite(change24h) ? change24h : null,
        volume24h: positiveStat(data?.volume24h),
        marketCap: positiveStat(data?.marketCap),
        priceSource: data?.priceSource === "dexpaprika" ? "dexpaprika" : undefined,
        changeSource: data?.changeSource === "dexpaprika" ? "dexpaprika" : undefined,
      };
    },
    enabled: visible && tickerPrice === null && liveDataFetched &&
      ((price <= 0 && liveData?.priceUsd == null) || (changeMissing && liveData?.change24h == null)) &&
      Boolean(normalizedName),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const {
    data: dexScreenerData,
    isFetching: dexScreenerFetching,
    isFetched: dexScreenerFetched,
  } = useQuery<CoinMarketData | null>({
    queryKey: ["coin-market-dexscreener", normalizedSymbol, normalizedName],
    queryFn: async () => {
      const response = await fetch(
        `${API_BASE}/coins/${encodeURIComponent(normalizedSymbol)}/dexscreener?name=${encodeURIComponent(normalizedName)}`,
      );
      if (!response.ok) return null;
      const data = await response.json();
      if (!data) return null;
      const priceUsd = Number(data.priceUsd);
      const rawChange = data.change24h;
      const change24h = rawChange === null || rawChange === undefined ? null : Number(rawChange);
      return {
        priceUsd: Number.isFinite(priceUsd) && priceUsd > 0 ? priceUsd : null,
        change24h: change24h !== null && Number.isFinite(change24h) ? change24h : null,
        volume24h: positiveStat(data.volume24h),
        marketCap: positiveStat(data.marketCap),
        priceSource: data.priceSource === "dexscreener" ? "dexscreener" : undefined,
        changeSource: data.changeSource === "dexscreener" ? "dexscreener" : undefined,
      };
    },
    enabled: visible && tickerPrice === null && dexPaprikaFetched &&
      ((price <= 0 && liveData?.priceUsd == null && dexPaprikaData?.priceUsd == null) ||
        (changeMissing && liveData?.change24h == null && dexPaprikaData?.change24h == null)) &&
      Boolean(normalizedName),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  const { data: freeCryptoData, isFetching: freeCryptoFetching } = useQuery<CoinMarketData | null>({
    queryKey: ["coin-market-freecryptoapi", normalizedSymbol],
    queryFn: async () => {
      const response = await fetch(
        `${API_BASE}/coins/${encodeURIComponent(normalizedSymbol)}/freecryptoapi`,
      );
      if (!response.ok) return null;
      const data = await response.json();
      if (!data) return null;
      const priceUsd = Number(data.priceUsd);
      const rawChange = data.change24h;
      const change24h = rawChange === null || rawChange === undefined ? null : Number(rawChange);
      return {
        priceUsd: Number.isFinite(priceUsd) && priceUsd > 0 ? priceUsd : null,
        change24h: change24h !== null && Number.isFinite(change24h) ? change24h : null,
        volume24h: positiveStat(data.volume24h),
        marketCap: positiveStat(data.marketCap),
        high24h: positiveStat(data.high24h),
        low24h: positiveStat(data.low24h),
        priceSource: data.priceSource === "freecryptoapi" ? "freecryptoapi" : undefined,
        changeSource: data.changeSource === "freecryptoapi" ? "freecryptoapi" : undefined,
      };
    },
    enabled: allowFreeCryptoFallback && visible && tickerPrice === null &&
      dexScreenerFetched &&
      ((price <= 0 && liveData?.priceUsd == null && dexPaprikaData?.priceUsd == null && dexScreenerData?.priceUsd == null) ||
        (changeMissing && liveData?.change24h == null && dexPaprikaData?.change24h == null && dexScreenerData?.change24h == null)),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  useEffect(() => {
    const fallbackPrice = liveData?.priceUsd ??
      (price <= 0 ? dexPaprikaData?.priceUsd ?? dexScreenerData?.priceUsd ?? freeCryptoData?.priceUsd ?? null : null);
    const fallbackChange = liveData?.change24h ??
      (changeMissing ? dexPaprikaData?.change24h ?? dexScreenerData?.change24h ?? freeCryptoData?.change24h ?? null : null);
    const marketCap = liveData?.marketCap ?? dexPaprikaData?.marketCap ?? dexScreenerData?.marketCap ?? freeCryptoData?.marketCap ?? null;
    const volume24h = liveData?.volume24h ?? dexPaprikaData?.volume24h ?? dexScreenerData?.volume24h ?? freeCryptoData?.volume24h ?? null;
    const high24h = liveData?.high24h ?? freeCryptoData?.high24h ?? null;
    const low24h = liveData?.low24h ?? freeCryptoData?.low24h ?? null;
    const data: CoinMarketData = {
      priceUsd: tickerPrice ?? fallbackPrice,
      change24h: tickerChange ?? fallbackChange,
      marketCap,
      volume24h,
      high24h,
      low24h,
      priceSource: tickerPrice !== null
        ? "ticker"
        : liveData?.priceUsd !== null && liveData?.priceUsd !== undefined
          ? liveData.priceSource
          : dexPaprikaData?.priceUsd !== null && dexPaprikaData?.priceUsd !== undefined
            ? dexPaprikaData.priceSource
            : dexScreenerData?.priceUsd !== null && dexScreenerData?.priceUsd !== undefined
              ? dexScreenerData.priceSource
              : freeCryptoData?.priceSource,
      changeSource: tickerChange !== null
        ? "ticker"
        : liveData?.change24h !== null && liveData?.change24h !== undefined
          ? liveData.changeSource
          : dexPaprikaData?.change24h !== null && dexPaprikaData?.change24h !== undefined
            ? dexPaprikaData.changeSource
            : dexScreenerData?.change24h !== null && dexScreenerData?.change24h !== undefined
              ? dexScreenerData.changeSource
              : freeCryptoData?.changeSource,
    };
    if (data.priceUsd !== null || data.change24h !== null || data.marketCap !== null ||
      data.volume24h !== null || data.high24h !== null || data.low24h !== null) {
      onResolved(normalizedSymbol, normalizedName, data);
    }
  }, [tickerPrice, tickerChange, liveData, dexPaprikaData, dexScreenerData, freeCryptoData, normalizedSymbol, normalizedName, onResolved, price, changeMissing]);

  const resolvedPrice = tickerPrice ??
    (price > 0 ? price : liveData?.priceUsd ?? dexPaprikaData?.priceUsd ?? dexScreenerData?.priceUsd ?? freeCryptoData?.priceUsd ?? 0);
  const loading = tickerFetching || isFetching || dexPaprikaFetching || dexScreenerFetching || freeCryptoFetching;
  const sourceLabels: Record<string, string> = {
    ticker: "OrahDEX pair ticker",
    cg: "CoinGecko",
    le: "LetsExchange rate",
    dexpaprika: "DexPaprika pool",
    dexscreener: "DexScreener pool",
    freecryptoapi: "FreeCryptoAPI",
  };
  const resolvedSource = tickerPrice !== null
    ? "ticker"
    : liveData?.priceUsd != null
      ? liveData.priceSource
      : dexPaprikaData?.priceUsd != null
        ? dexPaprikaData.priceSource
        : dexScreenerData?.priceUsd != null
          ? dexScreenerData.priceSource
          : freeCryptoData?.priceUsd != null
            ? freeCryptoData.priceSource
            : price > 0
              ? priceSource
              : null;

  return (
    <td
      ref={ref}
      className="px-3 py-2.5 text-right font-mono text-sm font-semibold tabular-nums"
      data-testid={`coin-price-${normalizedSymbol}`}
      title={resolvedSource ? `Price source: ${sourceLabels[resolvedSource] ?? resolvedSource}` : "No verified live price is available"}
    >
      {resolvedPrice > 0
        ? `${currencySymbol}${formatPrice(resolvedPrice)}`
        : <span className={loading ? "animate-pulse text-muted-foreground" : undefined}>
            {currencySymbol}{loading ? "…" : "—"}
          </span>}
    </td>
  );
}
