import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "@/lib/api";
import { parsePercentChange } from "@/lib/marketChange";
import { useVisibleMarketTicker } from "@/components/markets/MarketChangeValue";

export type CoinMarketData = {
  priceUsd: number | null;
  change24h: number | null;
  priceSource?: "ticker" | "cg" | "dexpaprika" | "dexscreener";
  changeSource?: "ticker" | "cg" | "dexpaprika" | "dexscreener";
};

export function CoinPriceValue({
  symbol,
  name,
  price,
  changeMissing,
  currencySymbol,
  formatPrice,
  onResolved,
}: {
  symbol: string;
  name: string;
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
  const rawTickerPrice = tickerMatchesPair ? Number(ticker?.lastPrice) : 0;
  const tickerPrice = Number.isFinite(rawTickerPrice) && rawTickerPrice > 0 ? rawTickerPrice : null;
  const parsedTickerChange = tickerMatchesPair
    ? parsePercentChange(ticker?.priceChangePercent, ticker?.priceChangePercent24h)
    : null;
  const tickerChange = parsedTickerChange !== null &&
    (parsedTickerChange !== 0 || typeof ticker?.priceChangeSource === "string")
    ? parsedTickerChange
    : null;

  const { data: liveData, isFetching, isFetched: liveDataFetched } = useQuery<CoinMarketData | null>({
    queryKey: ["coin-market-detail", normalizedSymbol],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/coins/${encodeURIComponent(normalizedSymbol)}/detail`);
      if (!response.ok) return null;
      const detail = await response.json();
      if (
        detail?._source !== "coingecko" ||
        String(detail.symbol ?? "").toUpperCase() !== normalizedSymbol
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

  const { data: dexScreenerData, isFetching: dexScreenerFetching } = useQuery<CoinMarketData | null>({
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

  useEffect(() => {
    const fallbackPrice = liveData?.priceUsd ??
      (price <= 0 ? dexPaprikaData?.priceUsd ?? dexScreenerData?.priceUsd ?? null : null);
    const fallbackChange = liveData?.change24h ??
      (changeMissing ? dexPaprikaData?.change24h ?? dexScreenerData?.change24h ?? null : null);
    const data: CoinMarketData = {
      priceUsd: tickerPrice ?? fallbackPrice,
      change24h: tickerChange ?? fallbackChange,
      priceSource: tickerPrice !== null
        ? "ticker"
        : liveData?.priceUsd !== null && liveData?.priceUsd !== undefined
          ? liveData.priceSource
          : dexPaprikaData?.priceUsd !== null && dexPaprikaData?.priceUsd !== undefined
            ? dexPaprikaData.priceSource
            : dexScreenerData?.priceSource,
      changeSource: tickerChange !== null
        ? "ticker"
        : liveData?.change24h !== null && liveData?.change24h !== undefined
          ? liveData.changeSource
          : dexPaprikaData?.change24h !== null && dexPaprikaData?.change24h !== undefined
            ? dexPaprikaData.changeSource
            : dexScreenerData?.changeSource,
    };
    if (data.priceUsd !== null || data.change24h !== null) onResolved(normalizedSymbol, normalizedName, data);
  }, [tickerPrice, tickerChange, liveData, dexPaprikaData, dexScreenerData, normalizedSymbol, normalizedName, onResolved, price, changeMissing]);

  const resolvedPrice = tickerPrice ??
    (price > 0 ? price : liveData?.priceUsd ?? dexPaprikaData?.priceUsd ?? dexScreenerData?.priceUsd ?? 0);
  const loading = tickerFetching || isFetching || dexPaprikaFetching || dexScreenerFetching;

  return (
    <td
      ref={ref}
      className="px-3 py-2.5 text-right font-mono text-sm font-semibold tabular-nums"
      data-testid={`coin-price-${normalizedSymbol}`}
    >
      {resolvedPrice > 0
        ? `${currencySymbol}${formatPrice(resolvedPrice)}`
        : <span className={loading ? "animate-pulse text-muted-foreground" : undefined}>
            {currencySymbol}{loading ? "…" : "—"}
          </span>}
    </td>
  );
}
