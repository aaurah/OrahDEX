import type { useWalletOrderPages } from "@/hooks/useWalletOrderPages";

export function WalletOrdersSummary({ data, symbol }: {
  data: ReturnType<typeof useWalletOrderPages>; symbol: string;
}) {
  if (!data.hasWallet) return null;
  return <div className="border-b border-border px-3 py-2 text-[11px] space-y-1" aria-live="polite">
    {data.needsAuthorization ? <>
      <p className="text-muted-foreground">
        Your orders are private to your wallet. Sign once to view them — no
        signature is requested on page load or refresh.
      </p>
      {data.authorizationDeclined && <p className="text-amber-400" role="alert">
        Signature declined — orders stay hidden until you sign.
      </p>}
      <button disabled={data.isAuthorizing}
        className="text-primary font-semibold underline disabled:opacity-50"
        onClick={() => void data.authorizeOrders()}>
        {data.isAuthorizing ? "Waiting for wallet signature…" : "Sign once to view your orders"}
      </button>
    </> : data.isPending ? <p className="text-muted-foreground">Loading orders across all pairs…</p> : !data.hasData ? null :
      <><p><strong>{data.total}</strong> total orders · <strong>{data.active}</strong> active ·{" "}
        <strong>{Math.max(0, data.total - data.active)}</strong> in history</p>
      <p className="text-muted-foreground">All pairs · {symbol} first ({data.selected}) · Loaded {data.orders.length} of {data.total}</p></>}
    {data.isError && <p className="text-amber-400" role="alert">
      Orders could not refresh. {data.error?.message}{" "}
      <button className="underline" onClick={() => void data.refetch()}>Retry</button>
    </p>}
    {!data.needsAuthorization && data.hasMore && <button disabled={data.isFetchingMore}
      className="text-primary underline disabled:opacity-50" onClick={() => void data.loadMore()}>
      {data.isFetchingMore ? "Loading more orders…" : "Load more orders"}
    </button>}
    {!data.needsAuthorization && data.hasData && <button className="ml-3 text-muted-foreground underline"
      onClick={() => void data.refetch()}>Refresh orders</button>}
  </div>;
}
