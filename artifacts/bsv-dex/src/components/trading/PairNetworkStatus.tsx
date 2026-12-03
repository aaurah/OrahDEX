import type { PairNetworkState } from "@/hooks/usePairNetworkSync";

export function PairNetworkStatus({ state }: { state: PairNetworkState }) {
  if (!state.visible) return null;
  return (
    <div className="shrink-0 border-b border-border bg-black px-3 py-2 text-xs">
      <div role="status" aria-live="polite" className={state.stage === "verified" ? "text-emerald-400" : state.stage === "error" ? "text-red-300" : "text-amber-200"}>
        <span className="font-semibold">{state.networkName ? `${state.networkName} · ` : ""}</span>
        {state.message}
      </div>
      {state.blocked && (state.stage === "error" || state.stage === "checking") && (
        <button type="button" onClick={state.retry} className="mt-1 min-h-10 rounded border border-emerald-500 px-3 text-emerald-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-300">
          Retry network check
        </button>
      )}
    </div>
  );
}
