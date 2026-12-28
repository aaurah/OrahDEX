import { useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useWalletStore } from "@/store/useWalletStore";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";
import {
  clearUnsentRetry, confirmOrderRetry, pendingRetry, prepareOrderRetry, syncOrderRetry, type RetryPlan,
} from "@/lib/orderRetry";

type Order = {
  id: string | number; walletAddress?: string | null; fundingRef?: string | null;
  status?: string; side?: string; symbol?: string;
};

/** Shared by desktop trading, mobile trading and the mobile portfolio. */
export function OrderRetryButton({ order }: { order: Order }) {
  const { address, internalEvmAddress, provider } = useWalletStore();
  const owner = provider === "orah-wallet" ? internalEvmAddress ?? address : address;
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<RetryPlan | null>(null);
  const [error, setError] = useState("");
  const [hash, setHash] = useState("");
  const [hasRequest, setHasRequest] = useState(false);
  const [stage, setStage] = useState("");
  if (order.status !== "open" || !order.fundingRef?.startsWith("evm-order:1:") ||
      !owner || owner.toLowerCase() !== order.walletAddress?.toLowerCase()) return null;
  const id = String(order.id);
  const wallet = owner;
  const refresh = () => queryClient.invalidateQueries({
    predicate: query => /orders|orderbook|ticker|candles|trades|balance/i.test(JSON.stringify(query.queryKey)),
  });
  const review = async () => {
    setOpen(true); setError(""); setPlan(null); setBusy(true);
    try {
      const saved = pendingRetry(id, wallet);
      setHash(saved?.txHash ?? ""); setHasRequest(Boolean(saved)); setStage("");
      if (!saved) setPlan(await prepareOrderRetry(id, wallet, order.fundingRef!));
    } catch (err) { setError(err instanceof Error ? err.message : "Could not verify a match."); }
    finally { setBusy(false); }
  };
  const confirm = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (hash) {
        setStage("Sign to prove wallet ownership, then verifying the existing transaction. No new transaction will be sent.");
        const proof = await walletRequestAuthHeaders({ address: wallet, network: "evm", provider: provider ?? undefined,
          resource: "financial-action", method: "POST",
          context: { action: "orders.retry-sync", orderId: id, txHash: hash.toLowerCase() } });
        await syncOrderRetry(id, wallet, hash, proof);
      } else if (plan) {
        setStage("Checking settlement status…");
        const savedHash = pendingRetry(id, wallet)?.txHash;
        const proof = savedHash ? await walletRequestAuthHeaders({ address: wallet, network: "evm", provider: provider ?? undefined,
          resource: "financial-action", method: "POST",
          context: { action: "orders.retry-sync", orderId: id, txHash: savedHash.toLowerCase() } }) : undefined;
        await confirmOrderRetry({
          plan, walletAddress: wallet, isOrahWallet: provider === "orah-wallet", authHeaders: proof,
          onSubmitted: txHash => {
            setHash(txHash); setHasRequest(true);
            setStage("Transaction submitted. Waiting for three Ethereum confirmations…");
          },
        });
      } else { throw new Error("Enter the settlement hash from your wallet to sync."); }
      setStage("Settlement confirmed and both orders synchronized.");
      setPlan(null); setHasRequest(false);
      await refresh();
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Settlement is not confirmed.");
      try {
        const saved = pendingRetry(id, wallet);
        setHasRequest(Boolean(saved));
        if (saved?.txHash) setHash(saved.txHash);
      } catch { /* Keep the original error and never submit automatically. */ }
      await refresh();
    } finally { setBusy(false); }
  };
  const [base, quote] = (plan?.symbol ?? order.symbol ?? "/").split("/");
  return <>
    <button type="button" onClick={review}
      className="m-1 rounded-lg border border-primary/40 px-2 py-1 text-[10px] font-semibold text-primary">
      Retry match
    </button>
    {open && createPortal(
      <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 p-4"
        onKeyDown={event => { if (event.key === "Escape" && !busy) setOpen(false); }}>
        <section role="dialog" aria-modal="true" aria-label="Retry matched trade"
          className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-border bg-background p-5 text-foreground shadow-xl">
          <h2 className="text-lg font-semibold">Complete matched trade</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Assets already locked on Ethereum settle directly to the buyer and seller. Settlement is relayer-only: your wallet cannot submit it, but you can sync an existing settlement transaction hash here.
          </p>
          {plan && !hasRequest && <dl className="my-4 space-y-3 text-sm">
            <div className="flex justify-between gap-3"><dt>Buyer receives</dt><dd>{plan.baseAmount} {base}</dd></div>
            <div className="flex justify-between gap-3"><dt>Buyer pays from escrow</dt><dd>{plan.quoteAmount} {quote}</dd></div>
            <div className="flex justify-between gap-3"><dt>Seller receives</dt><dd>{plan.sellerReceives} {quote}</dd></div>
            <div className="flex justify-between gap-3"><dt>Trading fee</dt><dd>{plan.feeAmount} {quote}</dd></div>
            <div><dt className="text-muted-foreground">Buyer wallet</dt><dd className="break-all text-xs">{plan.buyer}</dd></div>
            <div><dt className="text-muted-foreground">Seller wallet</dt><dd className="break-all text-xs">{plan.seller}</dd></div>
            <div><dt className="text-muted-foreground">Settlement contract</dt><dd className="break-all text-xs">{plan.escrowAddress}</dd></div>
          </dl>}
          {!hasRequest && plan && <p className="mb-3 text-xs text-amber-400">
            The authorised relayer settles matched orders. No wallet transaction will be requested here; cancellation remains available from My Orders.
          </p>}
          {hasRequest && <p className="my-3 text-sm text-amber-400">
            An earlier wallet request exists. Sync its transaction hash instead of sending again.
          </p>}
          {(!plan || hasRequest) && <label className="my-3 block text-sm">
            Public settlement transaction hash
            <input aria-label="Public settlement transaction hash" value={hash} onChange={event => setHash(event.target.value.trim())}
              disabled={busy} placeholder="0x…" className="mt-1 w-full rounded-lg border border-border bg-secondary p-2 text-xs" />
          </label>}
          {hash && <a href={`https://etherscan.io/tx/${hash}`} target="_blank" rel="noreferrer"
            className="my-2 block break-all text-xs text-primary underline">View submitted transaction on Etherscan</a>}
          <p aria-live="polite" className="my-2 text-sm text-muted-foreground">{stage || (busy ? "Checking on-chain orders…" : "")}</p>
          {error && <p role="alert" className="my-3 text-sm text-red-400">{error}</p>}
          <div className="mt-4 flex gap-2">
            <button type="button" disabled={busy} onClick={() => setOpen(false)}
              className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50">Close</button>
            <button type="button" disabled={busy || (!hash && (!plan || hasRequest))} onClick={confirm}
              className="flex-1 rounded-lg bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50">
              {busy ? "Please wait…" : hash ? "Sync submitted trade" : "Relayer-only settlement"}
            </button>
          </div>
          {hasRequest && !hash && !busy && <button type="button" className="mt-4 text-xs text-muted-foreground underline"
            onClick={async () => {
              if (!window.confirm("Only continue if you checked your wallet history and there is NO pending or completed settlement transaction. Otherwise paste its public hash above.")) return;
              try { clearUnsentRetry(id, wallet); await review(); }
              catch (err) { setError(err instanceof Error ? err.message : "Could not clear the unsent request."); }
            }}>I checked my wallet; no transaction was sent</button>}
        </section>
      </div>, document.body,
    )}
  </>;
}
