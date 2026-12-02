import { useQuery } from "@tanstack/react-query";

interface ReadinessResponse {
  symbol: string;
  routes: {
    ethereumWalletOrderbook: {
      available: boolean;
      walletCompatible: boolean;
      reason: string;
      canPlaceLimit: boolean;
      immediateLiquidity: boolean;
      immediateLiquidityNote: string;
      feeBps: number | null;
      assets: Array<{ symbol: string; address: string | null; decimals: number }>;
    };
    orderbook: {
      state: "unavailable" | "empty" | "resting_orders";
      eligibleOrderCount: number;
      note: string;
    };
    providerSwap: {
      state: string;
      available: boolean;
      orderbookLiquidity: boolean;
      reason: string;
    };
    crossChainOrderbook: { available: boolean; reason: string };
    onchainAmm: { available: boolean; reason: string };
    internalLedgerAmm: { available: boolean; reason: string };
    virtualAmmSimulation: { simulationAvailable: boolean; liveTradingAvailable: boolean; simulationOnly: boolean; reason: string };
    externalVenueDepth: { available: boolean; executable: boolean; reason: string };
  };
  networkCoverage: {
    evm: Array<{ chainId: number; name: string; orderbook: string; reason: string }>;
    nonEvm: Array<{ id: string; name: string; orderbook: string; reason: string }>;
  };
}

interface TradingRouteReadinessProps {
  apiBase: string;
  symbol: string;
  walletChainId?: number | null;
  compact?: boolean;
}

export function TradingRouteReadiness({
  apiBase,
  symbol,
  walletChainId,
  compact = false,
}: TradingRouteReadinessProps) {
  const query = useQuery({
    queryKey: ["trading-route-readiness", symbol, walletChainId ?? null],
    queryFn: async (): Promise<ReadinessResponse> => {
      const params = new URLSearchParams({ symbol });
      if (walletChainId != null) params.set("walletChainId", String(walletChainId));
      const response = await fetch(
        `${apiBase.replace(/\/$/, "")}/trading/readiness?${params.toString()}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw new Error("Route readiness could not be verified.");
      return response.json();
    },
    enabled: Boolean(symbol),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: 1,
  });

  const boxClass = compact
    ? "rounded-lg border border-border bg-background/70 px-2.5 py-2 text-[10px]"
    : "rounded-xl border border-border bg-card/80 px-3 py-2.5 text-[11px]";

  if (query.isPending) {
    return (
      <div className={`${boxClass} text-muted-foreground`} aria-live="polite">
        Checking actual orderbook and settlement readiness…
      </div>
    );
  }

  if (query.isError || !query.data) {
    return (
      <div className={`${boxClass} border-amber-500/30 text-amber-200`} role="status">
        Route readiness could not be verified. Order entry remains subject to server-side checks.
      </div>
    );
  }

  const { ethereumWalletOrderbook, orderbook, providerSwap, crossChainOrderbook } = query.data.routes;
  const currentWalletStatus = ethereumWalletOrderbook.available
    ? ethereumWalletOrderbook.walletCompatible
      ? "Ethereum wallet escrow is available for this pair."
      : "This pair is enabled only on Ethereum mainnet; the connected wallet is on another chain."
    : ethereumWalletOrderbook.reason;
  const bookStatus = orderbook.state === "empty"
    ? "No eligible customer limit orders are in the book; this is not reported as provider liquidity."
    : orderbook.state === "resting_orders"
      ? `${orderbook.eligibleOrderCount} eligible open customer order${orderbook.eligibleOrderCount === 1 ? "" : "s"} found. A fill still depends on price and size.`
      : "Orderbook data could not be verified.";

  return (
    <section className={boxClass} aria-label={`Trading route readiness for ${symbol}`}>
      <p className="font-semibold text-foreground">{currentWalletStatus}</p>
      <p className="mt-1 text-muted-foreground">{bookStatus}</p>
      {compact ? (
        <p className="mt-1 text-muted-foreground">
          Provider swaps need a separate live quote; cross-chain orderbook and AMM routes are not enabled.
        </p>
      ) : (
        <div className="mt-1 space-y-1 text-muted-foreground">
          <p>Provider swap: {providerSwap.reason}</p>
          <p>Cross-chain orderbook: {crossChainOrderbook.reason}</p>
          <p>On-chain AMM: {query.data.routes.onchainAmm.reason}</p>
          <p>Ledger AMM: {query.data.routes.internalLedgerAmm.reason}</p>
          <p>Virtual AMM: {query.data.routes.virtualAmmSimulation.reason}</p>
          <p>External venue depth: {query.data.routes.externalVenueDepth.reason}</p>
        </div>
      )}
      {ethereumWalletOrderbook.available && ethereumWalletOrderbook.assets.length > 0 && (
        <div className="mt-2 space-y-1 border-t border-border/70 pt-2 text-muted-foreground">
          <p>
            Ethereum fee: {ethereumWalletOrderbook.feeBps ?? "—"} bps
          </p>
          {ethereumWalletOrderbook.assets.map(asset => (
            <p key={`${asset.symbol}-${asset.address ?? "native"}`} className="break-all">
              {asset.symbol}: {asset.address ?? "native ETH"} · {asset.decimals} decimals
            </p>
          ))}
        </div>
      )}
      <details className="mt-2">
        <summary className="cursor-pointer select-none font-medium text-primary">
          Chain route status
        </summary>
        <div className="mt-2 space-y-2">
          {query.data.networkCoverage.evm.map(network => (
            <div key={`evm-${network.chainId}`} className="border-t border-border/70 pt-1.5">
              <p className="font-medium text-foreground">
                {network.name} (chain {network.chainId}) · {network.orderbook}
              </p>
              <p className="text-muted-foreground">{network.reason}</p>
            </div>
          ))}
          {query.data.networkCoverage.nonEvm.map(network => (
            <div key={network.id} className="border-t border-border/70 pt-1.5">
              <p className="font-medium text-foreground">
                {network.name} · {network.orderbook}
              </p>
              <p className="text-muted-foreground">{network.reason}</p>
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}
