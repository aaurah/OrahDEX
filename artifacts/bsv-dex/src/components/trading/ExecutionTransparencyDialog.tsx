import { useMemo } from "react";
import { currentExecutionEvidence } from "@/lib/executionEventHistory";
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Circle,
  Clock3,
  ExternalLink,
  FileDown,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface ExecutionEventView {
  sequence: number;
  stage: string;
  status: "verified" | "pending" | "failed" | "neutral";
  title: string;
  detail?: string | null;
  occurredAt: string;
  source: "backend" | "chain_receipt" | "provider_status" | "wallet";
  chainId?: number | null;
  txHash?: string | null;
  explorerUrl?: string | null;
  confirmations?: number | null;
  requiredConfirmations?: number | null;
  provider?: string | null;
}

export interface ExecutionSnapshotView {
  id: string;
  kind: "order" | "bsv_intent" | "evm_to_bsv_swap" | "provider_swap";
  status: string;
  symbol?: string | null;
  side?: "buy" | "sell" | null;
  orderType?: "market" | "limit" | null;
  amountIn?: string | null;
  amountOut?: string | null;
  amountLocked?: string | null;
  amountFilled?: string | null;
  amountRemaining?: string | null;
  amountRefunded?: string | null;
  assetIn?: string | null;
  assetOut?: string | null;
  chainId?: number | null;
  tokenAddress?: string | null;
  escrowAddress?: string | null;
  provider?: string | null;
  custodyRoute?: string | null;
  quoteExpiresAt?: string | null;
  fee?: string | null;
  slippage?: string | null;
  unsupportedReason?: string | null;
}

export interface ExecutionTransparencyDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  snapshot: ExecutionSnapshotView | null;
  events: ExecutionEventView[];
  loadState: "loading" | "ready" | "error" | "unsupported";
  errorMessage?: string | null;
  onDownloadReceipt(): void;
  onRetry(): void;
  settlementSyncAvailable?: boolean;
  settlementSyncState?: "idle" | "signing" | "syncing" | "success" | "error";
  settlementSyncMessage?: string | null;
  onSyncSettlement?(): void;
}

const sourceLabels: Record<ExecutionEventView["source"], string> = {
  backend: "Backend",
  chain_receipt: "Chain receipt",
  provider_status: "Provider status",
  wallet: "Wallet",
};

const statusLabels: Record<ExecutionEventView["status"], string> = {
  verified: "Verified",
  pending: "Pending",
  failed: "Failed",
  neutral: "Unverified",
};

function formatTimestamp(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value || "Time not provided";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

function StateIcon({ status }: { status: ExecutionEventView["status"] }) {
  if (status === "verified") return <CheckCircle2 aria-hidden="true" className="h-4 w-4" />;
  if (status === "pending") return <Clock3 aria-hidden="true" className="h-4 w-4" />;
  if (status === "failed") return <XCircle aria-hidden="true" className="h-4 w-4" />;
  return <Circle aria-hidden="true" className="h-4 w-4" />;
}

function DetailRow({ label, value }: { label: string; value?: string | null }) {
  if (value == null || value === "") return null;
  return (
    <div className="flex min-w-0 items-start justify-between gap-4 border-b border-white/10 py-2 last:border-0">
      <dt className="shrink-0 text-xs text-zinc-400">{label}</dt>
      <dd className="min-w-0 break-all text-right text-xs font-medium text-zinc-100">{value}</dd>
    </div>
  );
}

function getExecutionLabel(snapshot: ExecutionSnapshotView | null) {
  if (!snapshot) return "Execution";
  if (snapshot.kind === "order") {
    return [snapshot.side, snapshot.orderType, snapshot.symbol].filter(Boolean).join(" ") || "Order";
  }
  if (snapshot.kind === "bsv_intent") return "BSV transfer";
  if (snapshot.kind === "provider_swap") return "Third-party provider swap";
  return "Cross-chain swap";
}

function getStatusSummary(
  loadState: ExecutionTransparencyDialogProps["loadState"],
  events: ExecutionEventView[],
  snapshot: ExecutionSnapshotView | null,
) {
  if (loadState === "loading") return "Loading execution evidence.";
  if (loadState === "error") return "Execution evidence could not be loaded.";
  if (loadState === "unsupported") return "Execution evidence is unavailable for this route.";
  if (!snapshot && events.length === 0) return "No execution evidence is available yet.";
  const latest = events[events.length - 1];
  if (latest) return `Latest evidence: ${latest.title}. Status: ${statusLabels[latest.status]}.`;
  return "Execution details loaded. No stage evidence has been reported.";
}

export function ExecutionTransparencyDialog({
  open,
  onOpenChange,
  snapshot,
  events,
  loadState,
  errorMessage,
  onDownloadReceipt,
  onRetry,
  settlementSyncAvailable = false,
  settlementSyncState = "idle",
  settlementSyncMessage,
  onSyncSettlement,
}: ExecutionTransparencyDialogProps) {
  const chronologicalEvents = useMemo(
    () =>
      currentExecutionEvidence(events),
    [events],
  );
  const executionLabel = getExecutionLabel(snapshot);
  const liveSummary = getStatusSummary(loadState, chronologicalEvents, snapshot);
  const showSnapshot = loadState === "ready" && snapshot !== null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="dialog-execution-transparency"
        className="flex max-h-[min(88dvh,820px)] w-[calc(100vw-24px)] max-w-[620px] flex-col gap-0 overflow-hidden rounded-2xl border border-white/15 bg-black p-0 text-zinc-100 shadow-[0_28px_100px_rgba(0,0,0,0.75)] sm:w-full"
      >
        <DialogHeader className="shrink-0 border-b border-white/10 px-5 pb-5 pt-6 text-left sm:px-7 sm:pt-7">
          <div className="mb-4 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.22em] text-emerald-400">
            <ShieldCheck aria-hidden="true" className="h-4 w-4" />
            Execution evidence
          </div>
          <DialogTitle className="text-xl font-semibold tracking-tight text-zinc-50 sm:text-2xl">
            {executionLabel}
          </DialogTitle>
          <DialogDescription className="mt-2 max-w-[46ch] text-sm leading-relaxed text-zinc-400">
            A transparent record of reported execution stages and their supporting evidence.
          </DialogDescription>
          <p
            aria-live="polite"
            aria-atomic="true"
            data-testid="status-execution-summary"
            className="sr-only"
          >
            {liveSummary}
          </p>
        </DialogHeader>

        <div className="scrollbar-none min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-7">
          {loadState === "loading" && (
            <section aria-label="Loading execution evidence" data-testid="state-execution-loading">
              <div className="mb-5 flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.035] p-4">
                <LoaderCircle aria-hidden="true" className="h-5 w-5 animate-spin text-zinc-400" />
                <div className="space-y-1.5">
                  <p className="text-sm font-medium text-zinc-200">Loading reported activity</p>
                  <p className="text-xs text-zinc-500">No stage is marked verified until evidence is supplied.</p>
                </div>
              </div>
              <div className="space-y-3" aria-hidden="true">
                {[0, 1, 2].map((item) => (
                  <div key={item} className="flex gap-4">
                    <div className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-white/10" />
                    <div className="flex-1 space-y-2 py-1">
                      <div className="h-3 w-2/5 animate-pulse rounded bg-white/10" />
                      <div className="h-3 w-4/5 animate-pulse rounded bg-white/[0.06]" />
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {loadState === "error" && (
            <section
              aria-labelledby="execution-error-title"
              data-testid="state-execution-error"
              className="rounded-xl border border-red-500/30 bg-red-500/[0.07] p-4"
            >
              <div className="flex gap-3">
                <AlertCircle aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-red-400" />
                <div>
                  <h3 id="execution-error-title" className="text-sm font-semibold text-zinc-100">
                    Evidence could not be loaded
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                    {errorMessage || "The execution status is unknown. This does not confirm success or failure."}
                  </p>
                </div>
              </div>
            </section>
          )}

          {loadState === "unsupported" && (
            <section
              aria-labelledby="execution-unsupported-title"
              data-testid="state-execution-unsupported"
              className="rounded-xl border border-white/15 bg-white/[0.035] p-4"
            >
              <div className="flex gap-3">
                <Circle aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-zinc-500" />
                <div>
                  <h3 id="execution-unsupported-title" className="text-sm font-semibold text-zinc-100">
                    This route is not supported
                  </h3>
                  <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                    {snapshot?.unsupportedReason || errorMessage || "Execution evidence is not available for this route."}
                  </p>
                </div>
              </div>
            </section>
          )}

          {showSnapshot && snapshot && (
            <div className="space-y-6">
              <section aria-labelledby="execution-overview-title">
                <div className="mb-3 flex items-center justify-between gap-3">
                  <h3 id="execution-overview-title" className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-400">
                    Reported details
                  </h3>
                  <span
                    data-testid="text-execution-status"
                    className="max-w-[55%] truncate rounded-full border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[10px] font-medium text-zinc-300"
                  >
                    {snapshot.status}
                  </span>
                </div>
                <dl className="rounded-xl border border-white/10 bg-white/[0.025] px-3">
                  <DetailRow label="Execution ID" value={snapshot.id} />
                  {snapshot.kind === "order" && (
                    <>
                      <DetailRow label="Side" value={snapshot.side} />
                      <DetailRow label="Order type" value={snapshot.orderType} />
                      <DetailRow label="Symbol" value={snapshot.symbol} />
                    </>
                  )}
                  <DetailRow label="Input amount" value={snapshot.amountIn} />
                  <DetailRow label="Input asset" value={snapshot.assetIn} />
                  <DetailRow label="Output amount" value={snapshot.amountOut} />
                  <DetailRow label="Output asset" value={snapshot.assetOut} />
                  <DetailRow label="Amount locked" value={snapshot.amountLocked} />
                  <DetailRow label="Amount filled" value={snapshot.amountFilled} />
                  <DetailRow label="Amount remaining" value={snapshot.amountRemaining} />
                  <DetailRow label="Amount refunded" value={snapshot.amountRefunded} />
                  <DetailRow label="Fee" value={snapshot.fee} />
                  <DetailRow label="Slippage" value={snapshot.slippage} />
                  <DetailRow label="Chain ID" value={snapshot.chainId == null ? undefined : String(snapshot.chainId)} />
                  <DetailRow label="Token address" value={snapshot.tokenAddress} />
                  <DetailRow label="Escrow address" value={snapshot.escrowAddress} />
                  <DetailRow label="Provider" value={snapshot.provider} />
                  <DetailRow label="Custody route" value={snapshot.custodyRoute} />
                  <DetailRow label="Quote expires" value={snapshot.quoteExpiresAt} />
                  <DetailRow label="Verification limits" value={snapshot.unsupportedReason} />
                </dl>
              </section>

              <section aria-labelledby="execution-stages-title" data-testid="list-execution-stages">
                <div className="mb-3 flex items-end justify-between gap-3">
                  <div>
                    <h3 id="execution-stages-title" className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-400">
                      Stage history
                    </h3>
                    <p className="mt-1 text-xs text-zinc-500">Chronological, based only on supplied events</p>
                  </div>
                  <span className="font-mono text-[10px] tabular-nums text-zinc-500">
                    {chronologicalEvents.length} {chronologicalEvents.length === 1 ? "event" : "events"}
                  </span>
                </div>

                {chronologicalEvents.length === 0 ? (
                  <div
                    data-testid="state-execution-empty"
                    className="rounded-xl border border-dashed border-white/15 bg-white/[0.02] px-4 py-6 text-center"
                  >
                    <Circle aria-hidden="true" className="mx-auto h-5 w-5 text-zinc-600" />
                    <p className="mt-2 text-sm font-medium text-zinc-300">No stage evidence yet</p>
                    <p className="mt-1 text-xs text-zinc-500">There are no reported execution events to display.</p>
                  </div>
                ) : (
                  <ol className="space-y-0">
                    {chronologicalEvents.map((event, index) => {
                      const colorClass =
                        event.status === "verified"
                          ? "text-emerald-400"
                          : event.status === "pending"
                            ? "text-yellow-300"
                            : event.status === "failed"
                              ? "text-red-400"
                              : "text-zinc-500";
                      const railClass =
                        event.status === "verified"
                          ? "bg-emerald-500/50"
                          : event.status === "pending"
                            ? "bg-yellow-400/40"
                            : event.status === "failed"
                              ? "bg-red-500/40"
                              : "bg-white/15";
                      return (
                        <li
                          key={`${event.sequence}-${event.stage}-${event.occurredAt}`}
                          data-testid={`item-execution-stage-${event.sequence}`}
                          className="relative flex gap-3 pb-5 last:pb-0"
                        >
                          {index < chronologicalEvents.length - 1 && (
                            <span aria-hidden="true" className={`absolute left-[15px] top-8 h-[calc(100%-18px)] w-px ${railClass}`} />
                          )}
                          <span className={`relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-current/25 bg-black ${colorClass}`}>
                            <StateIcon status={event.status} />
                          </span>
                          <div className="min-w-0 flex-1 rounded-xl border border-white/10 bg-white/[0.025] p-3">
                            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                              <div className="min-w-0">
                                <p className="text-[10px] font-medium uppercase tracking-[0.12em] text-zinc-500">
                                  {event.stage}
                                </p>
                                <h4 className="mt-1 break-words text-sm font-semibold text-zinc-100">{event.title}</h4>
                              </div>
                              <span className={`shrink-0 text-[10px] font-semibold uppercase tracking-wide ${colorClass}`}>
                                {statusLabels[event.status]}
                              </span>
                            </div>
                            {event.detail && (
                              <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-relaxed text-zinc-400">
                                {event.detail}
                              </p>
                            )}
                            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/[0.07] pt-2 text-[10px] text-zinc-500">
                              <time dateTime={event.occurredAt}>{formatTimestamp(event.occurredAt)}</time>
                              <span>{sourceLabels[event.source]}</span>
                              {event.provider && <span>Provider: {event.provider}</span>}
                              {event.chainId != null && <span>Chain {event.chainId}</span>}
                              {event.confirmations != null && (
                                <span>
                                  Confirmations: {event.confirmations}
                                  {event.requiredConfirmations != null ? ` / ${event.requiredConfirmations}` : ""}
                                </span>
                              )}
                            </div>
                            {event.txHash && (
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                <code className="min-w-0 break-all rounded bg-black/70 px-2 py-1 font-mono text-[10px] text-zinc-300">
                                  {event.txHash}
                                </code>
                                {event.explorerUrl && (
                                  <a
                                    href={event.explorerUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    data-testid={`link-execution-explorer-${event.sequence}`}
                                    className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-[10px] font-medium text-zinc-300 underline decoration-white/30 underline-offset-4 transition-colors hover:text-emerald-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
                                  >
                                    View transaction
                                    <ExternalLink aria-hidden="true" className="h-3 w-3" />
                                  </a>
                                )}
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </section>
            </div>
          )}

          {loadState === "ready" && !snapshot && chronologicalEvents.length === 0 && (
            <section
              aria-label="No execution data"
              data-testid="state-execution-no-data"
              className="rounded-xl border border-dashed border-white/15 bg-white/[0.02] px-4 py-7 text-center"
            >
              <Circle aria-hidden="true" className="mx-auto h-5 w-5 text-zinc-600" />
              <p className="mt-2 text-sm font-medium text-zinc-300">No execution data available</p>
              <p className="mt-1 text-xs text-zinc-500">No snapshot or stage events were supplied.</p>
            </section>
          )}
        </div>

        <DialogFooter className="shrink-0 flex-col gap-3 border-t border-white/10 bg-black px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-7">
          <div className="max-w-[42ch] space-y-1">
            <p className="text-[11px] leading-relaxed text-zinc-500">
              Closing this dialog does not cancel an order or swap. Check the stage evidence before taking action.
            </p>
            {settlementSyncAvailable && (
              <>
                <p className="text-[10px] leading-relaxed text-zinc-500">
                  Signing authorizes a read-only Ethereum verification and database update. It will not send a transaction.
                </p>
                {settlementSyncMessage && (
                  <p role={settlementSyncState === "error" ? "alert" : "status"} className="text-[10px] leading-relaxed text-zinc-300">
                    {settlementSyncMessage}
                  </p>
                )}
              </>
            )}
          </div>
          <div className="flex w-full shrink-0 gap-2 sm:w-auto">
            {settlementSyncAvailable && (
              <button
                type="button"
                onClick={onSyncSettlement}
                disabled={settlementSyncState === "signing" || settlementSyncState === "syncing"}
                data-testid="button-sync-ethereum-settlement"
                className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg border border-amber-400/35 bg-amber-400/10 px-3 text-xs font-semibold text-amber-200 transition-colors hover:bg-amber-400/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 disabled:cursor-wait disabled:opacity-50 sm:flex-none"
              >
                {settlementSyncState === "signing" || settlementSyncState === "syncing"
                  ? <LoaderCircle aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                  : <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" />}
                {settlementSyncState === "signing" ? "Sign sync request" :
                  settlementSyncState === "syncing" ? "Verifying receipt…" : "Sync confirmed settlement"}
              </button>
            )}
            {loadState === "error" && (
              <button
                type="button"
                onClick={onRetry}
                data-testid="button-retry-execution"
                className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg border border-white/15 bg-white/[0.04] px-3 text-xs font-semibold text-zinc-200 transition-colors hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 sm:flex-none"
              >
                <RefreshCw aria-hidden="true" className="h-3.5 w-3.5" />
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={onDownloadReceipt}
              disabled={loadState !== "ready" || !snapshot}
              data-testid="button-download-execution-receipt"
              className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg border border-emerald-400/35 bg-emerald-400/10 px-3 text-xs font-semibold text-emerald-300 transition-colors hover:bg-emerald-400/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-zinc-600 sm:flex-none"
            >
              <FileDown aria-hidden="true" className="h-3.5 w-3.5" />
              Download receipt
            </button>
            <DialogClose asChild>
              <button
                type="button"
                data-testid="button-close-execution-dialog"
                className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-zinc-100 px-4 text-xs font-semibold text-black transition-colors hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 sm:flex-none"
              >
                {snapshot?.side === "buy" ? <ArrowDownLeft aria-hidden="true" className="h-3.5 w-3.5" /> : null}
                {snapshot?.side === "sell" ? <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" /> : null}
                Close
              </button>
            </DialogClose>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
