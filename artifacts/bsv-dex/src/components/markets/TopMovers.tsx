import { useMemo } from "react";
import { Link } from "wouter";
import { TrendingDown, TrendingUp } from "lucide-react";
import { CoinLogo } from "@/components/CoinLogo";

type MarketLike = {
  symbol?: string;
  baseAsset?: string;
  quoteAsset?: string;
  base?: string;
  quote?: string;
  lastPrice?: number | string;
  price?: number | string;
  priceChangePercent24h?: number | string | null;
  chg?: number | string | null;
  volume24h?: number | string;
  vol?: number | string;
  status?: string;
  type?: string;
};

type Mover = {
  symbol: string;
  base: string;
  quote: string;
  price: number;
  change: number;
  volume: number;
  type: string;
};

function displayPrice(price: number): string {
  if (price >= 10_000) return price.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (price >= 1) return price.toLocaleString(undefined, { maximumFractionDigits: 4 });
  if (price >= 0.01) return price.toFixed(4);
  if (price >= 0.0001) return price.toFixed(6);
  return price.toExponential(3);
}

function MoverList({ title, kind, items, loading, compact = false }: {
  title: string;
  kind: "gainers" | "losers";
  items: Mover[];
  loading: boolean;
  compact?: boolean;
}) {
  const positive = kind === "gainers";
  const Icon = positive ? TrendingUp : TrendingDown;

  return (
    <section
      className="overflow-hidden rounded-2xl border border-border/70 bg-card/60"
      aria-label={title}
      data-testid={`top-movers-${kind}`}
    >
      <div className={`flex items-center justify-between gap-3 border-b border-border/50 ${compact ? "px-2.5 py-2" : "px-4 py-3"}`}>
        <div className="flex items-center gap-2">
          <Icon className={`${compact ? "h-3.5 w-3.5" : "h-4 w-4"} ${positive ? "text-green-400" : "text-red-400"}`} />
          <h3 className={`${compact ? "text-xs" : "text-sm"} font-bold text-foreground`}>{title}</h3>
        </div>
      </div>
      <div className={`grid items-center border-b border-border/30 text-[9px] uppercase tracking-wider text-muted-foreground ${compact ? "grid-cols-[minmax(0,1fr)_auto] px-2.5 py-1.5" : "grid-cols-[minmax(0,1fr)_auto_68px] gap-3 px-4 py-1.5"}`}>
        <span>Pair</span>
        {!compact && <span className="text-right">Price</span>}
        <span className="text-right">24h %</span>
      </div>
      <div className="divide-y divide-border/30">
        {loading && items.length === 0 ? (
          Array.from({ length: 3 }, (_, index) => (
            <div key={index} className={`${compact ? "h-10" : "h-12"} animate-pulse bg-muted/10`} aria-hidden="true" />
          ))
        ) : items.length === 0 ? (
          <p className={`${compact ? "px-2.5 py-3 text-[10px]" : "px-4 py-4 text-xs"} text-muted-foreground`}>
            No verified changes.
          </p>
        ) : items.map((item, index) => {
          const route = item.type === "futures" ? "/futures/" : "/trade/";
          const pairPath = item.symbol.replace(/\//g, "-");
          return (
            <Link
              key={item.symbol}
              href={`${route}${pairPath}`}
              className={compact
                ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1 gap-y-0 px-2.5 py-2 transition-colors hover:bg-primary/5"
                : "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 px-4 py-2.5 transition-colors hover:bg-primary/5"}
              data-testid={`top-mover-${kind}-${item.symbol.replace(/[^a-zA-Z0-9-]/g, "-")}`}
            >
              <div className="col-start-1 flex min-w-0 items-center gap-1.5">
                {!compact && <span className="w-4 shrink-0 text-[10px] text-muted-foreground/60">{index + 1}</span>}
                <CoinLogo symbol={item.base} size={compact ? 17 : 23} />
                <span className={`${compact ? "text-[10px]" : "text-xs"} truncate font-semibold text-foreground`}>
                  {item.base}<span className="ml-0.5 font-normal text-muted-foreground">/{item.quote}</span>
                </span>
              </div>
              <span className={`${compact ? "col-start-2 text-[10px]" : "col-start-3 row-start-1 w-[68px] text-xs"} text-right font-mono font-bold tabular-nums ${positive ? "text-green-400" : "text-red-400"}`}>
                {item.change > 0 ? "+" : ""}{item.change.toFixed(2)}%
              </span>
              {compact ? (
                <span className="col-span-2 col-start-1 pl-[23px] text-[9px] leading-tight text-muted-foreground">
                  Price {displayPrice(item.price)}
                </span>
              ) : (
                <span className="col-start-2 row-start-1 text-right font-mono text-xs tabular-nums text-muted-foreground">
                  {displayPrice(item.price)}
                </span>
              )}
            </Link>
          );
        })}
      </div>
    </section>
  );
}

export function TopMovers({ markets, loading = false, limit = 5, compact = false }: {
  markets: MarketLike[];
  loading?: boolean;
  limit?: number;
  compact?: boolean;
}) {
  const { gainers, losers } = useMemo(() => {
    const unique = new Map<string, Mover>();
    for (const market of markets) {
      const type = String(market.type ?? "spot").toLowerCase();
      const status = String(market.status ?? "active").toLowerCase();
      if (!["spot", "futures"].includes(type) || status !== "active") continue;
      const symbol = String(market.symbol ?? "").replace(/-/g, "/");
      const [symbolBase, symbolQuote] = symbol.split("/");
      const base = String(market.baseAsset ?? market.base ?? symbolBase ?? "").toUpperCase();
      const quote = String(market.quoteAsset ?? market.quote ?? symbolQuote ?? "").toUpperCase();
      const price = Number(market.lastPrice ?? market.price);
      const rawChange = market.chg !== undefined ? market.chg : market.priceChangePercent24h;
      const change = rawChange === null || rawChange === undefined || rawChange === "" ? Number.NaN : Number(rawChange);
      const volume = Number(market.volume24h ?? market.vol) || 0;
      if (!symbol || !base || !quote || !(price > 0) || !Number.isFinite(change) || change === 0) continue;
      const existing = unique.get(symbol);
      if (!existing || volume > existing.volume) {
        unique.set(symbol, { symbol, base, quote, price, change, volume, type });
      }
    }
    const rows = [...unique.values()];
    return {
      gainers: rows.filter(row => row.change > 0).sort((a, b) => b.change - a.change || b.volume - a.volume).slice(0, limit),
      losers: rows.filter(row => row.change < 0).sort((a, b) => a.change - b.change || b.volume - a.volume).slice(0, limit),
    };
  }, [markets, limit]);

  return (
    <section className={`${compact ? "px-2 py-2" : "px-3 py-4 md:px-5"}`} data-testid="top-movers">
      <div className={`mx-auto grid max-w-7xl gap-3 ${compact ? "grid-cols-2 gap-2" : "grid-cols-1 sm:grid-cols-2"}`}>
        <MoverList title="Top Gainers" kind="gainers" items={gainers} loading={loading} compact={compact} />
        <MoverList title="Top Losers" kind="losers" items={losers} loading={loading} compact={compact} />
      </div>
    </section>
  );
}
