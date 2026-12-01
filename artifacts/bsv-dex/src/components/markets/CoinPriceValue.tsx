import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "@/lib/api";
import { parsePercentChange } from "@/lib/marketChange";
import { useVisibleMarketTicker } from "@/components/markets/MarketChangeValue";

export type CoinMarketData = {
  priceUsd: number | null;
  change24h: number | null;
  priceSource?: "ticker" | "cg";
  changeSource?: "ticker" | "cg";
};

export function CoinPriceValue({
  symbol,
  price,
  changeMissing,
  currencySymbol,
  formatPrice,
  onResolved,
}: {
  symbol: string;
  price: number;
  changeMissing: boolean;
  currencySymbol: string;
  formatPrice: (priceUsd: number) => string;
  onResolved: (symbol: string, data: CoinMarketData) => void;
}) {
  const normalizedSymbol = symbol.trim().toUpperCase();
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

  const { data: liveData, isFetching } = useQuery<CoinMarketData | null>({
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

  useEffect(() => {
    const data: CoinMarketData = {
      priceUsd: tickerPrice ?? (price <= 0 ? liveData?.priceUsd ?? null : null),
      change24h: tickerChange ?? (changeMissing ? liveData?.change24h ?? null : null),
      priceSource: tickerPrice !== null ? "ticker" : liveData?.priceSource,
      changeSource: tickerChange !== null ? "ticker" : liveData?.changeSource,
    };
    if (data.priceUsd !== null || data.change24h !== null) onResolved(normalizedSymbol, data);
  }, [tickerPrice, tickerChange, liveData, normalizedSymbol, onResolved, price, changeMissing]);

  const resolvedPrice = tickerPrice ?? (price > 0 ? price : liveData?.priceUsd ?? 0);
  const loading = tickerFetching || isFetching;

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
