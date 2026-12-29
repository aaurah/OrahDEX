import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Clock3, Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import { API_BASE } from "@/lib/api";
import { formatOrderbookReason } from "@/lib/ethereumOrderbookReadiness";

interface AssetRow {
  id: string;
  symbol: string;
  decimals: number;
  displayNetwork: string;
  legacyNetworkAliases: string[];
}

interface ProviderRow {
  id: string;
  name: string;
  quoteStatus: "available" | "credential_required" | "not_verified";
  executionStatus: "disabled";
  reason: string;
}

interface QuoteRow {
  quoteId: string;
  providerId: string;
  providerName: string;
  fromAmountAtomic: string;
  toAmountAtomic: string;
  minAmountAtomic: string | null;
  maxAmountAtomic: string | null;
  minBoundRoundedUp: boolean;
  maxBoundRoundedDown: boolean;
  quotedAt: string;
  expiresAt: string | null;
  executor: string | null;
  custody: string;
  feeDisclosure: string;
  provenance: string;
  executionReady: false;
  executionReason: string;
}

interface QuoteDepthResponse {
  samples: string[];
  quotes: QuoteRow[];
  failures: Array<{ providerId: string; reason: string; sampleAmountAtomic?: string; minAmountAtomic?: string; maxAmountAtomic?: string }>;
  executionStatus: "disabled";
  quoteJournal?: { status: string; actionable: false; note: string };
  bookSeparation: string;
  quoteDepthType: string;
  liveExecutionEnabled: false;
}

interface Props {
  fromSymbol: string;
  fromNetwork: string | null;
  toSymbol: string;
  toNetwork: string | null;
  amount: string;
}

function toAtomicAmount(value: string, decimals: number): string | null {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value.trim());
  if (!match || decimals < 0 || decimals > 30) return null;
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return null;
  const atomic = BigInt(match[1]) * 10n ** BigInt(decimals)
    + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
  return atomic > 0n ? atomic.toString() : null;
}

function fromAtomicAmount(value: string, decimals: number): string {
  const amount = BigInt(value);
  const scale = 10n ** BigInt(decimals);
  const whole = (amount / scale).toString();
  const fraction = (amount % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function formatAmount(value: string, decimals: number): string {
  const parsed = fromAtomicAmount(value, decimals);
  const [whole, fraction = ""] = parsed.split(".");
  const clipped = fraction.slice(0, 8).replace(/0+$/, "");
  return clipped ? `${whole}.${clipped}` : whole;
}

export function ProviderQuoteDepth({
  fromSymbol,
  fromNetwork,
  toSymbol,
  toNetwork,
  amount,
}: Props) {
  const [assets, setAssets] = useState<AssetRow[]>([]);
  const [providers, setProviders] = useState<ProviderRow[]>([]);
  const [response, setResponse] = useState<QuoteDepthResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [hasRequested, setHasRequested] = useState(false);
  const requestIdRef = useRef(0);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch(`${API_BASE}/universal-liquidity/assets`, { cache: "no-store" }).then(async (r) => {
        if (!r.ok) throw new Error(`Asset catalog unavailable (${r.status}).`);
        return r.json();
      }),
      fetch(`${API_BASE}/universal-liquidity/providers`, { cache: "no-store" }).then(async (r) => {
        if (!r.ok) throw new Error(`Provider status unavailable (${r.status}).`);
        return r.json();
      }),
    ]).then(([assetData, providerData]) => {
      if (!active) return;
      setAssets(Array.isArray(assetData.assets) ? assetData.assets : []);
      setProviders(Array.isArray(providerData.providers) ? providerData.providers : []);
      setCatalogError(null);
    }).catch((error) => {
      if (active) setCatalogError(error instanceof Error ? error.message : "Could not load verified routes.");
    });
    return () => { active = false; };
  }, []);

  const resolveAsset = useCallback((symbol: string, network: string | null) => {
    const normalizedSymbol = symbol.trim().toUpperCase();
    const normalizedNetwork = (network ?? "").trim().toUpperCase();
    if (!normalizedNetwork) return null;
    const matches = assets.filter((asset) =>
      asset.symbol.toUpperCase() === normalizedSymbol
      && asset.legacyNetworkAliases.some((alias) => alias.toUpperCase() === normalizedNetwork)
    );
    return matches.length === 1 ? matches[0] : null;
  }, [assets]);

  const fromAsset = useMemo(() => resolveAsset(fromSymbol, fromNetwork), [resolveAsset, fromSymbol, fromNetwork]);
  const toAsset = useMemo(() => resolveAsset(toSymbol, toNetwork), [resolveAsset, toSymbol, toNetwork]);
  const amountAtomic = useMemo(
    () => fromAsset ? toAtomicAmount(amount, fromAsset.decimals) : null,
    [amount, fromAsset],
  );

  useEffect(() => {
    requestIdRef.current += 1;
    setResponse(null);
    setQuoteError(null);
    setHasRequested(false);
    setLoading(false);
  }, [fromAsset?.id, toAsset?.id, amountAtomic]);

  const loadQuotes = useCallback(async () => {
    if (!fromAsset || !toAsset || !amountAtomic || fromAsset.id === toAsset.id) {
      setResponse(null);
      return;
    }
    const requestId = ++requestIdRef.current;
    setHasRequested(true);
    setLoading(true);
    setQuoteError(null);
    try {
      const result = await fetch(`${API_BASE}/universal-liquidity/quote-depth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromAssetId: fromAsset.id,
          toAssetId: toAsset.id,
          amountInAtomic: amountAtomic,
        }),
      });
      const data = await result.json();
      if (!result.ok) throw new Error(data.error ?? `Quote request failed (${result.status}).`);
      if (requestId === requestIdRef.current) setResponse(data);
    } catch (error) {
      if (requestId === requestIdRef.current) {
        setResponse(null);
        setQuoteError(error instanceof Error ? error.message : "Provider quotes are unavailable.");
      }
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [fromAsset, toAsset, amountAtomic]);

  const quoteRows = useMemo(() => {
    if (!response?.quotes) return [];
    return [...response.quotes].sort((a, b) => {
      const amountOrder = BigInt(a.fromAmountAtomic) - BigInt(b.fromAmountAtomic);
      if (amountOrder !== 0n) return amountOrder < 0n ? -1 : 1;
      const outputOrder = BigInt(b.toAmountAtomic) - BigInt(a.toAmountAtomic);
      return outputOrder < 0n ? -1 : outputOrder > 0n ? 1 : a.providerName.localeCompare(b.providerName);
    });
  }, [response]);

  const amountMessage = !fromAsset
    ? `No exact supported identity for ${fromSymbol} on ${fromNetwork || "an unspecified network"}.`
    : !toAsset
      ? `No exact supported identity for ${toSymbol} on ${toNetwork || "an unspecified network"}.`
      : !amountAtomic
        ? `Enter an amount with at most ${fromAsset.decimals} decimal places.`
        : null;

  return (
    <section className="rounded-xl border border-border bg-card overflow-hidden" aria-labelledby="provider-quote-depth-title">
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border/60">
        <div>
          <h3 id="provider-quote-depth-title" className="text-sm font-semibold">Provider quote samples</h3>
          <p className="text-[10px] text-muted-foreground mt-0.5">
            Amount-specific provider observations; not resting orders or fills.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadQuotes()}
          disabled={loading || !fromAsset || !toAsset || !amountAtomic}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40"
          aria-label="Refresh provider quote samples"
        >
          {loading ? <Loader2 size={13} className="animate-spin" /> : hasRequested ? <RefreshCw size={13} /> : null}
          {hasRequested ? "Refresh" : "Compare quotes"}
        </button>
      </div>

      <div className="p-3 space-y-3">
        <div className="flex items-start gap-2 rounded-lg border border-blue-500/20 bg-blue-500/5 px-3 py-2 text-[11px] text-blue-100/80">
          <ShieldAlert size={14} className="mt-0.5 shrink-0 text-blue-300" />
          <span>
            Quotes are kept separate from the native escrow order book. Provider execution is disabled here;
            no provider order or wallet transaction is created. Quote samples may be recorded for audit only.
          </span>
        </div>

        {catalogError && (
          <p role="alert" className="text-xs text-red-400">{catalogError}</p>
        )}
        {!catalogError && amountMessage && (
          <p className="text-xs text-muted-foreground">{amountMessage}</p>
        )}
        {quoteError && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-red-400">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" /> {quoteError}
          </p>
        )}

        {loading && (
          <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
            <Loader2 size={14} className="animate-spin" /> Requesting network-specific provider quotes…
          </div>
        )}

        {!loading && quoteRows.length > 0 && (
          <div className="space-y-2">
            {quoteRows.map((quote) => (
              <article key={quote.quoteId} className="rounded-lg border border-border/70 p-3">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="text-xs font-semibold">{quote.providerName}</span>
                  <span className="flex items-center gap-1 text-[10px] text-muted-foreground">
                    <Clock3 size={11} />
                    {quote.expiresAt
                      ? `Expires ${new Date(quote.expiresAt).toLocaleTimeString()}`
                      : `Observed ${new Date(quote.quotedAt).toLocaleTimeString()} · no provider expiry`}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 text-[11px]">
                  <div>
                    <p className="text-muted-foreground">Sample input</p>
                    <p className="font-mono">{formatAmount(quote.fromAmountAtomic, fromAsset?.decimals ?? 0)} {fromSymbol}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Provider output</p>
                    <p className="font-mono">{formatAmount(quote.toAmountAtomic, toAsset?.decimals ?? 0)} {toSymbol}</p>
                  </div>
                </div>
                <p className="mt-2 text-[10px] text-muted-foreground">
                  {quote.custody === "provider-custodied" ? "Provider custody/deposit route" : "Route custody not verified"}
                  {quote.executor ? ` · executor: ${quote.executor}` : ""}
                </p>
                {(quote.minBoundRoundedUp || quote.maxBoundRoundedDown) && (
                  <p className="mt-1 text-[10px] text-muted-foreground">
                    Provider limit precision was conservatively adjusted to whole on-chain units.
                  </p>
                )}
                <p className="mt-1 text-[10px] text-amber-300/80">{quote.feeDisclosure}</p>
                <p className="mt-1 text-[10px] text-muted-foreground">
                  {formatOrderbookReason(quote.executionReason, "Execution is disabled for this route.")}
                </p>
              </article>
            ))}
          </div>
        )}

        {!loading && !hasRequested && !amountMessage && (
          <p className="text-xs text-muted-foreground">Compare live provider quotes for this amount.</p>
        )}

        {response?.quoteJournal?.status === "unavailable" && (
          <p className="text-xs text-amber-300/80" role="status">{response.quoteJournal.note}</p>
        )}

        {!loading && response && quoteRows.length === 0 && (
          <p className="text-xs text-muted-foreground">No provider returned a valid quote for these exact assets and sample amounts.</p>
        )}

        {response?.failures?.length ? (
          <details className="rounded-lg border border-border/60 px-3 py-2">
            <summary className="cursor-pointer text-[11px] text-muted-foreground">
              Provider availability and unsupported routes ({response.failures.length})
            </summary>
            <ul className="mt-2 space-y-1.5">
              {response.failures.map((failure, index) => (
                <li key={`${failure.providerId}-${index}`} className="text-[10px] text-muted-foreground">
                  <span className="font-medium text-foreground">{failure.providerId}</span>
                  {failure.sampleAmountAtomic && fromAsset ? ` at ${formatAmount(failure.sampleAmountAtomic, fromAsset.decimals)} ${fromSymbol}` : ""}
                  : {formatOrderbookReason(failure.reason, "This provider did not return a usable quote for the selected amount.")}
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        {providers.length > 0 && (
          <details className="rounded-lg border border-border/60 px-3 py-2">
            <summary className="cursor-pointer text-[11px] text-muted-foreground">
              Provider readiness
            </summary>
            <ul className="mt-2 space-y-1.5">
              {providers.map((provider) => (
                <li key={provider.id} className="text-[10px] text-muted-foreground">
                  <span className="font-medium text-foreground">{provider.name}</span>
                  {" · "}
                  {provider.quoteStatus.replaceAll("_", " ")}
                  {" · "}
                  {formatOrderbookReason(provider.reason, "This provider's quote and execution readiness could not be verified.")}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
