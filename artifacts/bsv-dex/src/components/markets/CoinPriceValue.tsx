import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "@/lib/api";

export type CoinMarketData = {
  priceUsd: number | null;
  change24h: number | null;
};

type PriceListener = (visible: boolean) => void;
const priceListeners = new Map<Element, PriceListener>();
let priceObserver: IntersectionObserver | null = null;

function observePriceCell(element: Element, listener: PriceListener) {
  if (typeof IntersectionObserver === "undefined") {
    listener(true);
    return () => {};
  }

  priceObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      priceListeners.get(entry.target)?.(entry.isIntersecting);
    }
  }, { rootMargin: "240px" });
  priceListeners.set(element, listener);
  priceObserver.observe(element);

  return () => {
    priceListeners.delete(element);
    priceObserver?.unobserve(element);
    if (priceListeners.size === 0) {
      priceObserver?.disconnect();
      priceObserver = null;
    }
  };
}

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
  const ref = useRef<HTMLTableCellElement | null>(null);
  const [visible, setVisible] = useState(false);
  const normalizedSymbol = symbol.trim().toUpperCase();

  useEffect(() => {
    const element = ref.current;
    if (!element || price > 0) return;
    return observePriceCell(element, setVisible);
  }, [normalizedSymbol, price]);

  const { data: liveData, isFetching } = useQuery<CoinMarketData | null>({
    queryKey: ["coin-market-price", normalizedSymbol],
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
        : { priceUsd: normalizedPrice, change24h: normalizedChange };
    },
    enabled: visible && (price <= 0 || changeMissing) && Boolean(normalizedSymbol),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  useEffect(() => {
    if (
      liveData &&
      ((price <= 0 && liveData.priceUsd !== null) ||
        (changeMissing && liveData.change24h !== null))
    ) {
      onResolved(normalizedSymbol, liveData);
    }
  }, [liveData, normalizedSymbol, onResolved, price, changeMissing]);

  const resolvedPrice = price > 0 ? price : liveData?.priceUsd ?? 0;

  return (
    <td
      ref={ref}
      className="px-3 py-2.5 text-right font-mono text-sm font-semibold tabular-nums"
      data-testid={`coin-price-${normalizedSymbol}`}
    >
      {resolvedPrice > 0
        ? `${currencySymbol}${formatPrice(resolvedPrice)}`
        : <span className={isFetching ? "animate-pulse text-muted-foreground" : undefined}>
            {currencySymbol}{isFetching ? "…" : "—"}
          </span>}
    </td>
  );
}
