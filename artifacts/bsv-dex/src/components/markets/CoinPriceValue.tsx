import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "@/lib/api";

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
  currencySymbol,
  formatPrice,
  onResolved,
}: {
  symbol: string;
  price: number;
  currencySymbol: string;
  formatPrice: (priceUsd: number) => string;
  onResolved: (symbol: string, priceUsd: number) => void;
}) {
  const ref = useRef<HTMLTableCellElement | null>(null);
  const [visible, setVisible] = useState(false);
  const normalizedSymbol = symbol.trim().toUpperCase();

  useEffect(() => {
    const element = ref.current;
    if (!element || price > 0) return;
    return observePriceCell(element, setVisible);
  }, [normalizedSymbol, price]);

  const { data: livePriceUsd, isFetching } = useQuery<number | null>({
    queryKey: ["coin-market-price", normalizedSymbol],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/coins/${encodeURIComponent(normalizedSymbol)}/detail`);
      if (!response.ok) return null;
      const detail = await response.json();
      if (
        detail?._source !== "coingecko" ||
        String(detail.symbol ?? "").toUpperCase() !== normalizedSymbol
      ) return null;
      const value = Number(detail.priceUsd);
      return Number.isFinite(value) && value > 0 ? value : null;
    },
    enabled: visible && price <= 0 && Boolean(normalizedSymbol),
    staleTime: 5 * 60 * 1000,
    retry: false,
  });

  useEffect(() => {
    if (price <= 0 && livePriceUsd && livePriceUsd > 0) {
      onResolved(normalizedSymbol, livePriceUsd);
    }
  }, [livePriceUsd, normalizedSymbol, onResolved, price]);

  const resolvedPrice = price > 0 ? price : livePriceUsd ?? 0;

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
