import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import {
  ArrowLeft, ArrowRight, DollarSign, ExternalLink, FileText, Landmark, RefreshCw,
  Search, ShieldCheck, Wallet,
} from "lucide-react";
import { adminFetch } from "@/lib/adminFetch";
import { cn } from "@/lib/utils";

type Category = "all" | "fees" | "funds";

type FinanceEvent = {
  id: string;
  category: "fee" | "fund";
  type: string;
  status: string;
  occurredAt: string;
  source: string;
  asset: string | null;
  amount: string | null;
  walletAddress: string | null;
  reference: string | null;
  txHash: string | null;
  network: string | null;
  note: string | null;
  details: Record<string, unknown> | null;
};

type FinanceHistoryResponse = {
  rows: FinanceEvent[];
  total: number;
  page: number;
  limit: number;
  pages: number;
  note: string;
};

const PAGE_SIZE = 50;

function formatAmount(value: string): string {
  if (!/^-?\d+(\.\d+)?$/.test(value)) return value;
  return value.includes(".")
    ? value.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1")
    : value;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

function readable(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function transactionUrl(network: string | null, hash: string | null): string | null {
  if (!network || !hash) return null;
  const safeEvmHash = /^(0x)?[a-f0-9]{64}$/i.test(hash);
  const normalizedNetwork = network.toLowerCase();
  if (normalizedNetwork.includes("solana") && /^[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(hash)) {
    return `https://solscan.io/tx/${hash}`;
  }
  if (!safeEvmHash) return null;

  const explorers: Array<[string, string]> = [
    ["ethereum", "https://etherscan.io/tx/"],
    ["sepolia", "https://sepolia.etherscan.io/tx/"],
    ["bsc", "https://bscscan.com/tx/"],
    ["bnb", "https://bscscan.com/tx/"],
    ["polygon", "https://polygonscan.com/tx/"],
    ["arbitrum", "https://arbiscan.io/tx/"],
    ["optimism", "https://optimistic.etherscan.io/tx/"],
    ["base", "https://basescan.org/tx/"],
    ["avalanche", "https://subnets.avax.network/c-chain/tx/"],
    ["bsv", "https://whatsonchain.com/tx/"],
  ];
  const match = explorers.find(([name]) => normalizedNetwork.includes(name));
  return match ? `${match[1]}${hash}` : null;
}

function detailText(value: unknown): string {
  if (value == null || value === "") return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function statusTone(status: string): string {
  if (status.includes("completed") || status === "claimed" || status === "mint") {
    return "border-emerald-400/20 bg-emerald-400/10 text-emerald-300";
  }
  if (status.includes("failed") || status === "refunded" || status === "burn") {
    return "border-red-400/20 bg-red-400/10 text-red-300";
  }
  if (status.includes("estimate") || status.includes("pending") || status === "locked" || status === "processing") {
    return "border-amber-400/20 bg-amber-400/10 text-amber-300";
  }
  return "border-white/10 bg-white/5 text-white/60";
}

function FinanceEventRow({ event }: { event: FinanceEvent }) {
  const [expanded, setExpanded] = useState(false);
  const explorer = transactionUrl(event.network, event.txHash);
  const details = event.details ?? {};

  return (
    <>
      <tr data-testid={`row-finance-event-${event.id}`} className="border-t border-white/5 align-top text-white/75">
        <td className="whitespace-nowrap px-4 py-3 text-xs text-white/55">{formatDate(event.occurredAt)}</td>
        <td className="px-4 py-3">
          <span className={cn(
            "inline-flex rounded-full border px-2 py-1 text-[10px] font-bold uppercase tracking-wide",
            event.category === "fee"
              ? "border-blue-400/20 bg-blue-400/10 text-blue-300"
              : "border-violet-400/20 bg-violet-400/10 text-violet-300",
          )}>
            {event.category === "fee" ? "Fee" : "Funds"}
          </span>
          <p className="mt-1 text-xs font-semibold text-white">{readable(event.type)}</p>
        </td>
        <td className="px-4 py-3">
          <p className="text-xs text-white/80">{readable(event.source)}</p>
          {event.network && <p className="mt-1 text-[10px] text-white/35">{event.network}</p>}
        </td>
        <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs">
          {event.amount && event.asset
            ? <><span className="font-semibold text-white">{formatAmount(event.amount)}</span><span className="ml-1 text-white/45">{event.asset}</span></>
            : <span className="text-white/35">Amount not stored</span>}
        </td>
        <td className="px-4 py-3">
          <span className={cn("inline-flex rounded-full border px-2 py-1 text-[10px] font-semibold", statusTone(event.status))}>
            {readable(event.status)}
          </span>
          <p className="mt-1 max-w-64 text-[10px] leading-relaxed text-white/40">{event.note}</p>
        </td>
        <td className="max-w-52 px-4 py-3 text-xs">
          {explorer ? (
            <a data-testid={`link-finance-tx-${event.id}`} href={explorer} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-primary hover:text-primary/80" title={event.txHash ?? ""}>
              {event.txHash?.slice(0, 10)}…{event.txHash?.slice(-8)}
              <ExternalLink className="h-3 w-3 shrink-0" />
            </a>
          ) : event.txHash ? (
            <span className="font-mono text-white/50" title={event.txHash}>{event.txHash.slice(0, 10)}…{event.txHash.slice(-8)}</span>
          ) : (
            <span className="text-white/30">No tx hash</span>
          )}
          {event.reference && <p className="mt-1 truncate font-mono text-[10px] text-white/35" title={event.reference}>Ref: {event.reference}</p>}
        </td>
        <td className="px-3 py-3 text-right">
          <button
            type="button"
            data-testid={`button-finance-details-${event.id}`}
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}
            className="rounded-lg border border-white/10 px-2.5 py-1.5 text-[10px] font-semibold text-white/65 transition hover:border-primary/40 hover:text-white"
          >
            {expanded ? "Hide" : "Details"}
          </button>
        </td>
      </tr>
      {expanded && (
        <tr className="border-t border-white/5 bg-white/[0.02]">
          <td colSpan={7} className="px-4 py-4">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {Object.entries(details).map(([key, value]) => (
                <div key={key} className="min-w-0 rounded-lg border border-white/5 bg-black/10 p-3">
                  <p className="text-[10px] uppercase tracking-wider text-white/35">{readable(key)}</p>
                  <p className="mt-1 break-all font-mono text-xs text-white/75">{detailText(value)}</p>
                </div>
              ))}
              {event.walletAddress && (
                <div className="min-w-0 rounded-lg border border-white/5 bg-black/10 p-3 sm:col-span-2 xl:col-span-3">
                  <p className="text-[10px] uppercase tracking-wider text-white/35">Wallet / Contract Participant</p>
                  <p className="mt-1 break-all font-mono text-xs text-white/75">{event.walletAddress}</p>
                </div>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

export function AdminFinanceHistory() {
  const [category, setCategory] = useState<Category>("all");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [asset, setAsset] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const { data, isLoading, isFetching, error, refetch } = useQuery<FinanceHistoryResponse>({
    queryKey: ["admin-finance-history", category, search, asset, from, to, page],
    queryFn: async () => {
      const params = new URLSearchParams({
        category,
        page: String(page),
        limit: String(PAGE_SIZE),
      });
      if (search) params.set("search", search);
      if (asset.trim()) params.set("asset", asset.trim());
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      const response = await adminFetch(`/api/admin/finance-history?${params.toString()}`);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? "Could not load finance history");
      return body as FinanceHistoryResponse;
    },
    refetchInterval: 60_000,
    staleTime: 15_000,
  });

  const setFilter = (setter: (value: string) => void, value: string) => {
    setter(value);
    setPage(1);
  };

  return (
    <main className="mx-auto max-w-[1500px] space-y-5 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-black text-white">
            <Landmark className="h-6 w-6 text-primary" />
            Fees & Funds History
          </h1>
          <p className="mt-1 max-w-3xl text-sm text-white/50">
            Review recorded fee activity, withdrawals, internal ledger adjustments, and stored settlement events.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link data-testid="link-finance-profit-totals" href="/admin/profits" className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/70 hover:bg-white/10">
            <FileText className="h-3.5 w-3.5" /> Profit totals
          </Link>
          <Link data-testid="link-finance-current-balances" href="/admin/treasury" className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/70 hover:bg-white/10">
            <Wallet className="h-3.5 w-3.5" /> Current balances
          </Link>
          <Link data-testid="link-finance-fee-wallet" href="/admin/fee-wallet" className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/70 hover:bg-white/10">
            <Wallet className="h-3.5 w-3.5" /> Fee wallet
          </Link>
          <Link data-testid="link-finance-fee-settings" href="/admin/fees" className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/70 hover:bg-white/10">
            <DollarSign className="h-3.5 w-3.5" /> Fee settings
          </Link>
          <button
            type="button"
            data-testid="button-finance-history-refresh"
            onClick={() => refetch()}
            disabled={isFetching}
            className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white/70 hover:bg-white/10 disabled:opacity-50"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} /> Refresh
          </button>
        </div>
      </header>

      <div className="flex items-start gap-3 rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-xs leading-relaxed text-amber-100/70">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
        <p>
          This page shows records stored by OrahDEX. A fee accrual, withdrawal status, or saved transaction hash is not independent proof of a confirmed wallet transfer. User-funded HTLC records are not exchange custody. The app does not index every fee-recipient wallet or AMM contract transfer.
        </p>
      </div>

      <section className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-xl border border-white/10 bg-white/[0.03] p-1" role="group" aria-label="Finance history category">
          {([
            ["all", "All activity"],
            ["fees", "Fees"],
            ["funds", "Funds"],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              data-testid={`button-finance-category-${value}`}
              aria-pressed={category === value}
              onClick={() => { setCategory(value); setPage(1); }}
              className={cn(
                "rounded-lg px-3 py-2 text-xs font-semibold transition",
                category === value ? "bg-primary text-primary-foreground" : "text-white/55 hover:text-white",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="relative min-w-56 flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35" />
          <input
            type="search"
            data-testid="input-finance-search"
            aria-label="Search finance history"
            placeholder="Search source, wallet, reference, or hash"
            value={searchInput}
            onChange={(event) => {
              setSearchInput(event.target.value);
              setPage(1);
            }}
            className="w-full rounded-xl border border-white/10 bg-white/[0.03] py-2.5 pl-9 pr-3 text-xs text-white outline-none placeholder:text-white/30 focus:border-primary/50"
          />
        </label>
        <label className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-white/45">
          Asset
          <input
            data-testid="input-finance-asset"
            aria-label="Filter by asset"
            value={asset}
            onChange={(event) => setFilter(setAsset, event.target.value)}
            placeholder="All"
            className="w-24 bg-transparent font-mono text-white outline-none placeholder:text-white/30"
          />
        </label>
        <label className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-white/45">
          From
          <input
            type="date"
            data-testid="input-finance-from"
            aria-label="Start date"
            value={from}
            onChange={(event) => setFilter(setFrom, event.target.value)}
            className="bg-transparent text-white outline-none"
          />
        </label>
        <label className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-white/45">
          To
          <input
            type="date"
            data-testid="input-finance-to"
            aria-label="End date"
            value={to}
            onChange={(event) => setFilter(setTo, event.target.value)}
            className="bg-transparent text-white outline-none"
          />
        </label>
      </section>

      {error && (
        <div role="alert" data-testid="status-finance-history-error" className="rounded-xl border border-red-500/20 bg-red-500/5 p-4 text-sm text-red-300">
          Finance history could not be loaded. Refresh to try again.
        </div>
      )}

      <section className="overflow-hidden rounded-2xl border border-white/10 bg-[#0f1629]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/5 px-4 py-4 sm:px-5">
          <div>
            <h2 className="text-sm font-bold uppercase tracking-wider text-white">Activity records</h2>
            <p className="mt-1 text-xs text-white/40">
              {data ? `${data.total.toLocaleString()} matching records · page ${data.page} of ${data.pages}` : "Loading records"}
            </p>
          </div>
          <p className="text-[10px] text-white/35">Newest first · {PAGE_SIZE} per page</p>
        </div>
        {isLoading && !data ? (
          <div className="space-y-2 p-4" aria-label="Loading finance history">
            {[0, 1, 2, 3, 4].map((item) => <div key={item} className="h-12 animate-pulse rounded-lg bg-white/5" />)}
          </div>
        ) : data?.rows.length ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1050px] text-left">
                <thead className="bg-white/[0.02] text-[10px] uppercase tracking-wider text-white/40">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Date</th>
                    <th className="px-4 py-3 font-semibold">Type</th>
                    <th className="px-4 py-3 font-semibold">Source / Network</th>
                    <th className="px-4 py-3 text-right font-semibold">Amount</th>
                    <th className="px-4 py-3 font-semibold">Status / Meaning</th>
                    <th className="px-4 py-3 font-semibold">Transaction / Reference</th>
                    <th className="px-3 py-3 text-right font-semibold">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((event) => <FinanceEventRow key={event.id} event={event} />)}
                </tbody>
              </table>
            </div>
            <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-white/5 px-4 py-3 sm:px-5">
              <p className="text-xs text-white/40">
                Showing {((data.page - 1) * data.limit + 1).toLocaleString()}–{Math.min(data.page * data.limit, data.total).toLocaleString()} of {data.total.toLocaleString()}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="button-finance-previous"
                  onClick={() => setPage(value => Math.max(1, value - 1))}
                  disabled={data.page <= 1 || isFetching}
                  className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-3 py-2 text-xs text-white/65 hover:bg-white/5 disabled:opacity-35"
                >
                  <ArrowLeft className="h-3.5 w-3.5" /> Previous
                </button>
                <button
                  type="button"
                  data-testid="button-finance-next"
                  onClick={() => setPage(value => Math.min(data.pages, value + 1))}
                  disabled={data.page >= data.pages || isFetching}
                  className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-3 py-2 text-xs text-white/65 hover:bg-white/5 disabled:opacity-35"
                >
                  Next <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </footer>
          </>
        ) : (
          <div data-testid="status-finance-history-empty" className="px-6 py-14 text-center">
            <Landmark className="mx-auto h-8 w-8 text-white/20" />
            <p className="mt-3 text-sm font-semibold text-white/65">No matching finance records</p>
            <p className="mt-1 text-xs text-white/35">Try a wider date range or clear the search and asset filters.</p>
          </div>
        )}
      </section>
      {data && <p className="text-[11px] leading-relaxed text-white/35">{data.note}</p>}
    </main>
  );
}
