import type { PairNetworkState } from "@/hooks/usePairNetworkSync";

export function PairNetworkStatus({ state }: { state: PairNetworkState }) {
  if (!state.visible) return null;
  const address = state.walletAddress
    ? `${state.walletAddress.slice(0, 6)}…${state.walletAddress.slice(-4)}`
    : "unavailable";
  return (
    <div className="shrink-0 border-b border-border bg-black px-3 py-2 text-xs">
      <div
        data-testid="status-pair-wallet-route"
        role="status"
        aria-live="polite"
        className={state.stage === "verified" ? "text-emerald-400" : state.stage === "error" || state.stage === "disconnected" ? "text-red-300" : "text-amber-200"}
      >
        <p className="font-semibold">
          {state.pairSymbol} · {state.requiredNetworkName || (state.stage === "disconnected" ? "Wallet disconnected" : "No verified route")}
        </p>
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          Wallet {address}
          {state.connectedNetworkName ? ` · Connected to ${state.connectedNetworkName}` : ""}
        </p>
        <p className="mt-0.5">{state.message}</p>
      </div>
      {state.blocked && (state.stage === "error" || state.stage === "checking" || state.stage === "manual") && (
        <button
          type="button"
          data-testid="button-recheck-pair-wallet"
          aria-label="Recheck pair wallet session"
          onClick={state.retry}
          className="mt-1 min-h-10 rounded border border-emerald-500 px-3 text-emerald-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-300"
        >
          {state.stage === "manual" ? "Check wallet session" : "Retry network check"}
        </button>
      )}
    </div>
  );
}
