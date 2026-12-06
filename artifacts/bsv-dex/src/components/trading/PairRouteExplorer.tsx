import { useEffect, useRef, useState } from "react";
import { API_BASE } from "@/lib/api";
import { formatOrderbookReason } from "@/lib/ethereumOrderbookReadiness";
import { useWalletStore } from "@/store/useWalletStore";
import { useWalletModalStore } from "@/store/useWalletModalStore";
import type { NativeAmmQuote } from "@/lib/nativeAmmRoute";

interface Asset {
  id: string;
  chainRef: string;
  symbol: string;
  name: string;
  decimals: number;
  displayNetwork: string;
}
interface Route {
  id: string;
  kind: string;
  eligible: boolean;
  reason: string;
  href?: string | null;
  quote?: ({ toAmountAtomic: string; toAmountMinAtomic: string; provider: string } & Partial<NativeAmmQuote>) | null;
}
interface Result {
  fromAssetId: string;
  toAssetId: string;
  amountInAtomic: string;
  checkedAt: string;
  routes: Route[];
}

export function routeInputAmount(value: string, decimals: number): string {
  const parts = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (value.length > 110 || !parts || (parts[2]?.length ?? 0) > decimals) {
    throw new Error("Enter an exact positive amount within the source asset's decimal precision.");
  }
  const amount = BigInt(parts[1]) * 10n ** BigInt(decimals)
    + BigInt((parts[2] ?? "").padEnd(decimals, "0") || "0");
  if (amount <= 0n || amount >= 2n ** 256n) throw new Error("Amount is outside the supported range.");
  return amount.toString();
}

/** Discovery only. Existing order signing, fee consent and gas checks stay in
 * Trade; this component cannot send a transaction or create an order. */
export function PairRouteExplorer() {
  const { address, chainId, network, provider } = useWalletStore();
  const [assets, setAssets] = useState<Asset[]>([]);
  const [fromId, setFromId] = useState("");
  const [toId, setToId] = useState("");
  const [search, setSearch] = useState("");
  const [amount, setAmount] = useState("0.01");
  const [slippage, setSlippage] = useState("50");
  const [samples, setSamples] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [submittedHash, setSubmittedHash] = useState<string | null>(() =>
    useWalletStore.getState().pendingTxs.find(tx =>
      tx.chainId === 1 && tx.label === `Native Ethereum AMM swap (${useWalletStore.getState().address?.toLowerCase()})`
      && tx.status === "pending")?.hash ?? null);
  const [confirmed, setConfirmed] = useState(false);
  const [walletRequestStarted, setWalletRequestStarted] = useState(false);
  const executionGuard = useRef(false);
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const selectionKey = `${fromId}|${toId}|${amount}|${slippage}|${address}|${chainId}|${provider}`;
  const currentSelection = useRef(selectionKey);
  currentSelection.current = selectionKey;

  useEffect(() => {
    const abort = new AbortController();
    fetch(`${API_BASE}/trading/routes/assets`, { cache: "no-store", signal: abort.signal })
      .then(async response => {
        if (!response.ok) throw new Error("The exact-chain asset catalog is unavailable.");
        const data = await response.json();
        if (!Array.isArray(data.assets) || !data.assets.length) throw new Error("No registered assets were returned.");
        setAssets(data.assets);
        setFromId(data.assets.find((a: Asset) => a.id === "eip155:1/slip44:60")?.id ?? data.assets[0].id);
        setToId(data.assets.find((a: Asset) => a.chainRef === "eip155:1" && a.symbol === "A8")?.id
          ?? data.assets.find((a: Asset) => a.chainRef === "eip155:1" && a.symbol === "USDC")?.id ?? "");
      })
      .catch(reason => { if (!abort.signal.aborted) setError(reason.message); });
    return () => abort.abort();
  }, []);

  useEffect(() => {
    request.current += 1;
    controller.current?.abort();
    setResult(null);
    setLoading(false);
    setError(null);
    return () => controller.current?.abort();
  }, [fromId, toId, amount, slippage, samples, address, chainId, network, provider]);

  async function checkRoutes() {
    const id = ++request.current;
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const from = assets.find(asset => asset.id === fromId);
      if (!from || !toId || fromId === toId) throw new Error("Choose two different assets.");
      const amountInAtomic = routeInputAmount(amount, from.decimals);
      const bps = Number(slippage);
      if (!/^\d{1,3}$/.test(slippage) || bps > 500) throw new Error("Slippage must be 0–500 whole basis points.");
      const response = await fetch(`${API_BASE}/trading/routes`, {
        method: "POST", cache: "no-store", signal: abort.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromAssetId: fromId, toAssetId: toId, amountInAtomic, slippageBps: bps,
          walletAddress: network === "evm" ? address : null,
          walletChainId: network === "evm" ? chainId : null,
          includeProviderSamples: samples,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Route verification failed.");
      if (id !== request.current) return;
      if (data.fromAssetId !== fromId || data.toAssetId !== toId || data.amountInAtomic !== amountInAtomic
        || !Array.isArray(data.routes)) throw new Error("Route response does not match the selected pair and amount.");
      setResult(data);
    } catch (reason) {
      if (!abort.signal.aborted && id === request.current) setError(reason instanceof Error ? reason.message : "Route verification failed.");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }
  async function executeMarket(route: Route) {
    if (!address || !result || !route.quote || executionGuard.current || walletRequestStarted || submittedHash) return;
    executionGuard.current = true;
    const selectedKey = currentSelection.current;
    setExecuting(true);
    setError(null);
    try {
      const { executeNativeAmmQuote } = await import("@/lib/nativeAmmRoute");
      await executeNativeAmmQuote(route.quote as NativeAmmQuote, {
        sender: address, fromAssetId: result.fromAssetId, toAssetId: result.toAssetId,
        amountAtomic: result.amountInAtomic, slippageBps: Number(slippage),
      }, setSubmittedHash, () => setWalletRequestStarted(true), () => currentSelection.current === selectedKey);
      setConfirmed(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Swap outcome is not verified. Inspect wallet activity before retrying.");
    } finally {
      executionGuard.current = false;
      setExecuting(false);
    }
  }
  const visible = assets.filter(asset =>
    `${asset.symbol} ${asset.name} ${asset.chainRef} ${asset.id}`.toLowerCase().includes(search.toLowerCase()));
  const options = (selected: string) => assets.filter(asset => asset.id === selected || visible.includes(asset));
  const inputClass = "w-full rounded-md border border-border bg-background p-2 text-xs";
  return (
    <section className="rounded-xl border border-border bg-card p-4 space-y-3" aria-label="Verified pair route discovery">
      <h2 className="text-sm font-semibold">Find a verified trading route</h2>
      <p className="text-xs text-muted-foreground">
        Assets are identified by network and contract—not ticker alone. A listing does not guarantee liquidity.
      </p>
      <label className="block text-xs">Search registered assets
        <input className={inputClass} value={search} onChange={event => setSearch(event.target.value)} placeholder="Symbol, chain ID or contract" />
      </label>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block text-xs">Source asset
          <select className={inputClass} value={fromId} onChange={event => setFromId(event.target.value)}>
            <option value="">Choose an asset</option>
            {options(fromId).map(asset => <option key={asset.id} value={asset.id}>{asset.symbol} · {asset.chainRef} · {asset.id.split("/")[1]}</option>)}
          </select>
        </label>
        <label className="block text-xs">Destination asset
          <select className={inputClass} value={toId} onChange={event => setToId(event.target.value)}>
            <option value="">Choose an asset</option>
            {options(toId).map(asset => <option key={asset.id} value={asset.id}>{asset.symbol} · {asset.chainRef} · {asset.id.split("/")[1]}</option>)}
          </select>
        </label>
        <label className="block text-xs">Source amount
          <input className={inputClass} inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} />
        </label>
        <label className="block text-xs">Maximum slippage in basis points
          <input className={inputClass} inputMode="numeric" value={slippage} onChange={event => setSlippage(event.target.value)} />
        </label>
      </div>
      <label className="flex gap-2 items-start text-xs text-muted-foreground">
        <input type="checkbox" checked={samples} onChange={event => setSamples(event.target.checked)} />
        Include separate provider-deposit estimates. These are not atomic escrow, orderbook depth or guaranteed fills.
      </label>
      {!address && <button className="text-xs underline" onClick={() => useWalletModalStore.getState().open()}>Connect wallet for account-specific route checks</button>}
      <button className="rounded-md bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground disabled:opacity-50"
        disabled={loading || !assets.length} onClick={checkRoutes}>
        {loading ? "Checking routes…" : "Check routes"}
      </button>
      {error && <p role="alert" className="text-xs text-amber-400">{error}</p>}
      {walletRequestStarted && !submittedHash && !executing && <p className="text-xs text-amber-400">
        A wallet transaction request was made. No retry or wallet fallback will be sent. Check wallet activity before starting another trade.
      </p>}
      {submittedHash && <p className="text-xs">
        {confirmed ? "Recipient output verified after two confirmations." : "Transaction submitted; output is not yet verified. Do not resend."}{" "}
        <a className="underline" target="_blank" rel="noreferrer" href={`https://etherscan.io/tx/${submittedHash}`}>View saved transaction</a>
      </p>}
      {confirmed && <button className="text-xs underline" onClick={() => {
        setSubmittedHash(null); setConfirmed(false); setWalletRequestStarted(false); setResult(null);
      }}>Start another route check</button>}
      {result && <div className="space-y-2" aria-live="polite">
        {result.routes.map(route => <article key={route.id} className="rounded-md border border-border p-3 text-xs space-y-1">
          <h3 className="font-semibold">{route.id} · {route.kind}</h3>
          <p className={route.eligible ? "text-emerald-400" : "text-muted-foreground"}>
            {formatOrderbookReason(route.reason, "This route's wallet settlement path could not be verified.")}
          </p>
          {route.quote && <p>Provider: {route.quote.provider}. Quoted output: {route.quote.toAmountAtomic} atomic units.
            Protected minimum: {route.quote.toAmountMinAtomic}.
            {route.quote.adapter !== "ethereum-v2-native" && " Quote terms only; execution remains blocked."}</p>}
          {route.eligible && route.quote?.adapter === "ethereum-v2-native" && <button
            className="rounded-md bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50"
            disabled={executing || walletRequestStarted || Boolean(submittedHash)}
            onClick={() => executeMarket(route)}>
            {executing ? "Waiting for wallet / confirmation…" : "Review wallet-funded market swap"}
          </button>}
          {route.eligible && route.href?.startsWith("/trade/") && <>
            <p>Funds are locked in wallet escrow until fill or cancellation. A resting limit order may not fill.
              Trade will recheck your signer, live chain, balance and gas before requesting consent.</p>
            <a className="inline-block underline text-primary" href={route.href}>Open funded limit-order market</a>
          </>}
        </article>)}
        <p className="text-[11px] text-muted-foreground">
          {walletRequestStarted ? "Wallet transaction state is shown above; route discovery itself reserves no funds."
            : "No transaction was sent. No funds were reserved."} Recheck routes when your wallet, network or amount changes.
        </p>
      </div>}
    </section>
  );
}
