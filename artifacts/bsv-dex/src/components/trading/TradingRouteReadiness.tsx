import {
  getEthereumOrderbookBlockerMessage,
  useTradingReadiness,
} from "@/hooks/useTradingReadiness";
import { formatOrderbookReason } from "@/lib/ethereumOrderbookReadiness";

interface TradingRouteReadinessProps {
  apiBase: string;
  symbol: string;
  walletAddress?: string | null;
  walletNetwork?: string | null;
  walletChainId?: number | null;
  compact?: boolean;
}

export function TradingRouteReadiness({
  apiBase,
  symbol,
  walletAddress,
  walletNetwork,
  walletChainId,
  compact = false,
}: TradingRouteReadinessProps) {
  const query = useTradingReadiness(apiBase, symbol, {
    walletChainId,
    walletAddress,
    enabled: Boolean(symbol),
    refetchIntervalMs: 60_000,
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

  const { ethereumWalletOrderbook, walletToWalletOrderbook, orderbook } = query.data.routes;
  const networkName = walletNetwork === "evm" && walletChainId != null
    ? query.data.networkCoverage.evm.find(network => network.chainId === walletChainId)?.name ?? `EVM chain ${walletChainId}`
    : walletNetwork === "bsv-test"
      ? "Bitcoin SV Testnet"
      : query.data.networkCoverage.nonEvm.find(network => network.id === walletNetwork)?.name
        ?? (walletNetwork ? walletNetwork.toUpperCase() : "not connected");
  const connectedWalletOnOtherNetwork = walletNetwork
    ? walletNetwork !== "evm" || (walletChainId != null && walletChainId !== 1)
    : walletChainId != null && walletChainId !== 1;
  const readinessBlocker = walletNetwork === "evm"
    ? getEthereumOrderbookBlockerMessage(query.data, walletChainId, query.isError)
    : null;
  const currentWalletStatus = readinessBlocker ??
    (walletToWalletOrderbook.available && ethereumWalletOrderbook.canPlaceLimit
      ? "This allowlisted pilot wallet can place a limit order for this pair on Ethereum mainnet, subject to preflight caps."
      : ethereumWalletOrderbook.routeAvailable && connectedWalletOnOtherNetwork
        ? `This pair has an Ethereum pilot route, but the connected wallet is on ${networkName}. OrahDEX will not switch it.`
        : ethereumWalletOrderbook.routeAvailable
          ? "Ethereum pilot route is available for this pair; connect the allowlisted pilot wallet on Ethereum mainnet."
          : "No verified wallet-to-wallet orderbook route is available for this pair.");
  const accountLabel = walletAddress
    ? `${walletAddress.slice(0, 8)}…${walletAddress.slice(-6)}`
    : "No wallet connected";
  const bookStatus = orderbook.state === "empty"
    ? "No eligible customer limit orders are currently visible in this book."
    : orderbook.state === "resting_orders"
      ? `${orderbook.eligibleOrderCount} eligible open customer order${orderbook.eligibleOrderCount === 1 ? "" : "s"} found. A fill still depends on price and size.`
      : "Orderbook data could not be verified.";

  return (
    <section className={boxClass} aria-label={`Trading route readiness for ${symbol}`}>
      <p className="font-semibold text-foreground">{currentWalletStatus}</p>
      <p className="mt-1 text-muted-foreground">
        Pair identity: {query.data.pairIdentity.state === "verified"
          ? `verified on ${query.data.pairIdentity.canonicalNetwork?.name} (chain ${query.data.pairIdentity.canonicalNetwork?.chainId})`
          : query.data.pairIdentity.state === "not_listed"
            ? "not found in the market listing"
            : "unverified; pair remains listed"}
      </p>
      <p className="mt-1 text-muted-foreground">
        Source wallet: {accountLabel} · {networkName}
      </p>
      {query.data.pairIdentity.state !== "verified" && (
        <p className="mt-1 text-amber-200">
          {formatOrderbookReason(query.data.pairIdentity.reason, "Pair identity could not be verified.")}
        </p>
      )}
      {!walletToWalletOrderbook.available &&
        query.data.pairIdentity.state === "verified" && (
          <p className="mt-1 text-amber-200">
            {formatOrderbookReason(walletToWalletOrderbook.reason, "This wallet trading route is not available.")}
          </p>
        )}
      <p className="mt-1 text-muted-foreground">{bookStatus}</p>
      {compact ? (
        <p className="mt-1 text-muted-foreground">
          Trade uses customer orders and verified wallet escrow only.
        </p>
      ) : (
        <div className="mt-1 space-y-1 text-muted-foreground">
          <p>Trade execution uses customer orders and verified wallet escrow only.</p>
        </div>
      )}
      {ethereumWalletOrderbook.available && ethereumWalletOrderbook.assets.length > 0 && (
        <div className="mt-2 space-y-1 border-t border-border/70 pt-2 text-muted-foreground">
          <p>
            Ethereum fee: {ethereumWalletOrderbook.feeBps ?? "—"} bps of settled quote; network gas is separate.
          </p>
          <p>
            Funds are locked from the source wallet in escrow until filled or canceled. Unfilled escrow is refunded to the maker; fees apply to settled fills.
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
              <p className="text-muted-foreground">
                {formatOrderbookReason(network.reason, "No verified settlement route for this network.")}
              </p>
            </div>
          ))}
          {query.data.networkCoverage.nonEvm.map(network => (
            <div key={network.id} className="border-t border-border/70 pt-1.5">
              <p className="font-medium text-foreground">
                {network.name} · {network.orderbook}
              </p>
              <p className="text-muted-foreground">
                {formatOrderbookReason(network.reason, "No verified settlement route for this network.")}
              </p>
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}
