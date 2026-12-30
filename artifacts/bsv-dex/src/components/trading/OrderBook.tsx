import { useState, useRef, useEffect } from "react";
import { OrderBook as OrderBookType } from '@workspace/api-client-react';
import { formatPrice, formatVolume, formatFixed } from '@/lib/utils';
import { cn } from '@/lib/utils';
import type { Trade } from '@workspace/api-client-react';
import { CheckCircle2 } from "lucide-react";
import { useSettingsStore } from '@/store/useSettingsStore';
import ExternalDepthPanel from "./ExternalDepthPanel";

export interface OrderBookFill {
  price: string;
  amount: string;
  side: "buy" | "sell";
  ts: number;
}

export interface ExternalFlash {
  price: number;
  side: "buy" | "sell";
  ts: number;
}

type BookMode = "full" | "asks" | "bids";
type Panel = "book" | "trades" | "depth";

interface OrderBookProps {
  data: OrderBookType;
  lastPrice?: number;
  onFill?: (fill: OrderBookFill) => void;
  symbol?: string;
  trades?: Trade[];
  /** External flash trigger — fired when a buy/sell order is placed or LE swap confirmed */
  externalFlash?: ExternalFlash | null;
}

export function OrderBook({
  data,
  lastPrice,
  onFill,
  symbol = "BTC/USDT",
  trades: tradesProp = [],
  externalFlash,
}: OrderBookProps) {
  const trades = Array.isArray(tradesProp) ? tradesProp : [];
  const { compactOrderBook, animatePriceChanges, highContrastPrices } = useSettingsStore();
  const [mode, setMode] = useState<BookMode>("full");
  const [panel, setPanel] = useState<Panel>("book");
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [spreadFlash, setSpreadFlash] = useState<"buy" | "sell" | null>(null);
  const [spreadLabel, setSpreadLabel] = useState<string>("");
  const spreadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const prevTradeCountRef = useRef(trades.length);
  const [newTradeIdx, setNewTradeIdx] = useState<number | null>(null);
  const newTradeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (trades.length > prevTradeCountRef.current) {
      setNewTradeIdx(0);
      if (newTradeTimer.current) clearTimeout(newTradeTimer.current);
      newTradeTimer.current = setTimeout(() => setNewTradeIdx(null), 900);
    }
    prevTradeCountRef.current = trades.length;
  }, [trades.length]);

  useEffect(() => {
    if (!externalFlash) return;
    const { side } = externalFlash;
    setSpreadFlash(side);
    setSpreadLabel(side === "buy" ? "✓ Buy filled" : "✓ Sell filled");
    if (spreadTimer.current) clearTimeout(spreadTimer.current);
    spreadTimer.current = setTimeout(() => { setSpreadFlash(null); setSpreadLabel(""); }, 1200);

    if (side === "buy" && data.asks.length > 0) {
      const key = `ask-${data.asks.length - 1}`;
      setFlashKey(key);
    } else if (side === "sell" && data.bids.length > 0) {
      setFlashKey("bid-0");
    }
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashKey(null), 900);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalFlash?.ts]);

  function handleFill(fill: OrderBookFill, key: string) {
    onFill?.(fill);
    setFlashKey(key);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashKey(null), 600);
  }

  const parts = symbol.split(/[/-]/);
  const base  = parts[0] ?? "BTC";
  const quote = parts[1] ?? "USDT";

  const maxTotal = Math.max(
    ...data.bids.map(b => Number.isFinite(b.total) ? b.total : 0),
    ...data.asks.map(a => Number.isFinite(a.total) ? a.total : 0),
    1,
  );

  const showAsks = mode === "full" || mode === "asks";
  const showBids = mode === "full" || mode === "bids";
  const isPositive = lastPrice != null && lastPrice > 0;

  return (
    <div className="flex flex-col h-full bg-card font-mono tabular-nums overflow-hidden">
      {/* Top tabs */}
      <div className="flex items-center border-b border-border shrink-0">
        {(["book", "trades", "depth"] as Panel[]).map(p => (
          <button
            key={p}
            onClick={() => setPanel(p)}
            className={cn(
              "flex-1 py-2 text-[10px] font-semibold transition-colors border-b-2",
              panel === p
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {p === "book" ? "Order Book" : p === "trades" ? "Market Trades" : "Market Depth"}
          </button>
        ))}

        {panel === "book" && (
          <div className="flex items-center gap-0.5 px-2 shrink-0">
            {(["full", "asks", "bids"] as BookMode[]).map(m => (
              <button
                key={m}
                title={m === "full" ? "Full book" : m === "asks" ? "Asks only" : "Bids only"}
                onClick={() => setMode(m)}
                className={cn(
                  "w-5 h-5 rounded flex items-center justify-center transition-colors",
                  mode === m ? "bg-secondary" : "hover:bg-secondary/50"
                )}
              >
                {m === "full" && (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <rect x="1" y="1" width="10" height="4" rx="0.5" fill="#ef4444" fillOpacity="0.7"/>
                    <rect x="1" y="7" width="10" height="4" rx="0.5" fill="#22c55e" fillOpacity="0.7"/>
                  </svg>
                )}
                {m === "asks" && (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <rect x="1" y="1" width="10" height="10" rx="0.5" fill="#ef4444" fillOpacity="0.7"/>
                  </svg>
                )}
                {m === "bids" && (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                    <rect x="1" y="1" width="10" height="10" rx="0.5" fill="#22c55e" fillOpacity="0.7"/>
                  </svg>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Market Trades panel */}
      {panel === "trades" && (
        <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <div className="flex justify-between px-2 py-1 text-[9px] text-muted-foreground border-b border-border shrink-0 font-sans">
            <span>Price({quote})</span>
            <span>Amount({base})</span>
            <span>Time</span>
          </div>
          <div className="flex-1 overflow-y-auto min-h-0">
            {trades.length === 0 ? (
              <div className="flex items-center justify-center h-16 text-[10px] text-muted-foreground">No trades yet</div>
            ) : (
              trades.slice(0, 50).map((t: Trade, i) => (
                <div
                  key={t.id ?? i}
                  className={cn(
                    "flex justify-between px-2 transition-all duration-300",
                    compactOrderBook ? "py-px" : "py-1",
                    i === newTradeIdx && animatePriceChanges
                      ? (t.side === "buy" ? "bg-buy/25 animate-in fade-in slide-in-from-top-1 duration-200" : "bg-sell/25 animate-in fade-in slide-in-from-top-1 duration-200")
                      : i === newTradeIdx
                        ? (t.side === "buy" ? "bg-buy/25" : "bg-sell/25")
                        : "hover:bg-white/5"
                  )}
                >
                  <span className={cn(
                    "text-[10px] font-medium",
                    highContrastPrices
                      ? (t.side === "buy" ? "text-green-400" : "text-red-400")
                      : (t.side === "buy" ? "text-buy" : "text-sell")
                  )}>{formatPrice(t.price)}</span>
                  <span className="text-[10px] text-foreground">{formatFixed(t.quantity, 3)}</span>
                  <span className="text-[10px] text-muted-foreground">{new Date(t.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* External market depth (Gate.io + MEXC, display only) */}
      {panel === "depth" && (
        <div className="p-1">
          <ExternalDepthPanel symbol={symbol || "BSV/USDT"} />
        </div>
      )}

      {/* Order Book panel */}
      {panel === "book" && (
        <>
          <div className="flex justify-between px-2 py-1 text-[9px] text-muted-foreground border-b border-border shrink-0 font-sans">
            <span className="flex-1">Price({quote})</span>
            <span className="w-16 text-right">Amount({base})</span>
            <span className="w-16 text-right">Total({quote})</span>
          </div>

          <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
            {showAsks && (
              <div className={cn("overflow-hidden flex flex-col justify-end", showBids ? "flex-1" : "flex-1")}>
                {data.asks.slice(-20).reverse().map((ask, i) => {
                  const exactAsk = ask as typeof ask & { priceExact?: string; quantityExact?: string };
                  const key = `ask-${i}`;
                  const pct = (ask.total / maxTotal) * 100;
                  const isFlash = flashKey === key;
                  return (
                    <div
                      key={key}
                      className={cn(
                        "relative flex items-center px-2 cursor-pointer group transition-colors duration-100",
                        compactOrderBook ? "py-px" : "py-1",
                        isFlash ? "bg-sell/30" : "hover:bg-sell/10"
                      )}
                      onClick={() => handleFill({
                        price: exactAsk.priceExact ?? String(ask.price),
                        amount: exactAsk.quantityExact ?? String(ask.quantity),
                        side: "buy",
                        ts: Date.now(),
                      }, key)}
                    >
                      <div className="absolute right-0 top-0 h-full bg-sell/12 transition-all duration-300" style={{ width: `${pct}%` }} />
                      <span className={cn("flex-1 text-[10px] relative z-10", highContrastPrices ? "text-red-400" : "text-sell")}>{exactAsk.priceExact ?? formatPrice(ask.price, 2)}</span>
                      <span className="w-16 text-right text-foreground text-[10px] relative z-10">{exactAsk.quantityExact ?? formatFixed(ask.quantity, 3)}</span>
                      <span className="w-16 text-right text-muted-foreground text-[10px] relative z-10">{formatVolume(ask.total)}</span>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Spread / current price row */}
            {showAsks && showBids && (
              <div className="shrink-0">
                <div className={cn(
                  "py-1.5 px-2 border-y border-border flex items-center justify-between transition-all duration-300",
                  spreadFlash === "buy"  && "bg-buy/20 border-buy/40 ring-1 ring-buy/30",
                  spreadFlash === "sell" && "bg-sell/20 border-sell/40 ring-1 ring-sell/30",
                  !spreadFlash && "bg-white/[0.02]"
                )}>
                  <span className={cn(
                    "text-sm font-bold leading-none transition-colors duration-200",
                    spreadFlash === "buy"  ? "text-buy" :
                    spreadFlash === "sell" ? "text-sell" :
                    isPositive ? "text-buy" : "text-sell"
                  )}>
                    {lastPrice ? formatPrice(lastPrice) : '—'}
                  </span>
                  {spreadFlash ? (
                    <span className={cn(
                      "text-[9px] font-bold animate-in fade-in duration-150 flex items-center gap-1",
                      spreadFlash === "buy" ? "text-buy" : "text-sell"
                    )}>
                      <CheckCircle2 className="w-3 h-3 shrink-0" />
                      {spreadLabel}
                    </span>
                  ) : (
                    <span className="text-[9px] text-muted-foreground/50 italic">Mark Price</span>
                  )}
                </div>
              </div>
            )}

            {showBids && (
              <div className={cn("overflow-hidden", showAsks ? "flex-1" : "flex-1")}>
                {data.bids.slice(0, 20).map((bid, i) => {
                  const exactBid = bid as typeof bid & { priceExact?: string; quantityExact?: string };
                  const key = `bid-${i}`;
                  const pct = (bid.total / maxTotal) * 100;
                  const isFlash = flashKey === key;
                  return (
                    <div
                      key={key}
                      className={cn(
                        "relative flex items-center px-2 cursor-pointer group transition-colors duration-100",
                        compactOrderBook ? "py-px" : "py-1",
                        isFlash ? "bg-buy/30" : "hover:bg-buy/10"
                      )}
                      onClick={() => handleFill({
                        price: exactBid.priceExact ?? String(bid.price),
                        amount: exactBid.quantityExact ?? String(bid.quantity),
                        side: "sell",
                        ts: Date.now(),
                      }, key)}
                    >
                      <div className="absolute right-0 top-0 h-full bg-buy/12 transition-all duration-300" style={{ width: `${pct}%` }} />
                      <span className={cn("flex-1 text-[10px] relative z-10", highContrastPrices ? "text-green-400" : "text-buy")}>{exactBid.priceExact ?? formatPrice(bid.price, 2)}</span>
                      <span className="w-16 text-right text-foreground text-[10px] relative z-10">{exactBid.quantityExact ?? formatFixed(bid.quantity, 3)}</span>
                      <span className="w-16 text-right text-muted-foreground text-[10px] relative z-10">{formatVolume(bid.total)}</span>
                    </div>
                  );
                })}

              </div>
            )}
            {data.bids.length === 0 && data.asks.length === 0 && (
              <div className="flex items-center justify-center h-16 text-[10px] text-muted-foreground">
                No resting orders in the native order book.
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
