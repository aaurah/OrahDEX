import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { cn } from "@/lib/utils";
import { parsePercentChange } from "@/lib/marketChange";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const visibilityCallbacks = new Map<Element, (visible: boolean) => void>();
let sharedObserver: IntersectionObserver | null = null;

export type VisibleMarketTicker = {
  symbol?: string;
  lastPrice?: number | string | null;
  priceChangePercent?: number | string | null;
  priceChangePercent24h?: number | string | null;
  priceChangeSource?: string | null;
};

const VERIFIED_PRICE_SOURCES = new Set([
  "binance",
  "gateio",
  "gateio-cross",
  "coingecko",
  "coinpaprika",
  "dexpaprika",
  "dexscreener",
  "freecryptoapi",
  "letsexchange",
  "simpleswap",
  "coinbase",
  "kraken",
  "hyperliquid",
  "whatsonchain",
]);

export function isVerifiedMarketDataSource(source: unknown): boolean {
  return VERIFIED_PRICE_SOURCES.has(String(source ?? "").trim().toLowerCase());
}

function observeMarketRow(element: Element, callback: (visible: boolean) => void) {
  if (typeof IntersectionObserver === "undefined") {
    callback(true);
    return () => {};
  }
  sharedObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      visibilityCallbacks.get(entry.target)?.(entry.isIntersecting);
    }
  }, { rootMargin: "240px" });
  visibilityCallbacks.set(element, callback);
  sharedObserver.observe(element);

  return () => {
    visibilityCallbacks.delete(element);
    sharedObserver?.unobserve(element);
    if (visibilityCallbacks.size === 0) {
      sharedObserver?.disconnect();
      sharedObserver = null;
    }
  };
}

export function useVisibleMarketTicker<T extends HTMLElement>(symbol: string) {
  const ref = useRef<T | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    return observeMarketRow(node, setVisible);
  }, [symbol]);

  const { data, isFetching } = useQuery<VisibleMarketTicker | null>({
    queryKey: ["visible-market-change", symbol],
    queryFn: async () => {
      const response = await fetch(`${BASE}/api/markets/${encodeURIComponent(symbol)}/ticker`);
      if (!response.ok) return null;
      return response.json();
    },
    enabled: visible && Boolean(symbol),
    staleTime: 60_000,
    refetchInterval: visible ? 60_000 : false,
    retry: false,
  });

  return { ref, data, visible, isFetching };
}

export function useVisibleMarketChange<T extends HTMLElement>(
  symbol: string,
  fallbackChange: number | null,
) {
  const { ref, data } = useVisibleMarketTicker<T>(symbol);
  const tickerChange = parsePercentChange(data?.priceChangePercent, data?.priceChangePercent24h);
  const hasVerifiedTickerChange = tickerChange !== null &&
    isVerifiedMarketDataSource(data?.priceChangeSource);
  const change = hasVerifiedTickerChange ? tickerChange : fallbackChange;

  return { ref, change };
}

export function MarketChangeValue({
  symbol,
  fallbackChange,
  variant = "plain",
  className,
}: {
  symbol: string;
  fallbackChange: number | null;
  variant?: "plain" | "badge";
  className?: string;
}) {
  const { ref, change } = useVisibleMarketChange<HTMLSpanElement>(symbol, fallbackChange);
  const isUp = change !== null && change >= 0;
  const tone = change === null
    ? "text-muted-foreground"
    : isUp ? "text-green-400" : "text-red-400";

  return (
    <span
      ref={ref}
      title={change === null ? "No verified 24-hour change is available for this market." : undefined}
      className={cn(
        "tabular-nums",
        tone,
        variant === "badge" && (change === null
          ? "inline-flex min-w-[60px] items-center justify-center rounded bg-muted/20 px-2 py-0.5 text-xs font-bold"
          : `inline-flex min-w-[60px] items-center justify-center rounded px-2 py-0.5 text-xs font-bold ${isUp ? "bg-green-500/15" : "bg-red-500/15"}`),
        className,
      )}
    >
      {change === null ? "—" : `${isUp ? "+" : ""}${change.toFixed(2)}%`}
    </span>
  );
}
