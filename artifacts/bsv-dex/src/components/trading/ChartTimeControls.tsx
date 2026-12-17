import { CANDLE_INTERVALS, CHART_RANGES } from "@/lib/chartTimeframes";

export function ChartTimeControls({ kind, value, onChange }: {
  kind: "candles" | "range"; value: string; onChange: (value: string) => void;
}) {
  const options = kind === "candles" ? CANDLE_INTERVALS : CHART_RANGES.map(id => ({ id, label: id }));
  return (
    <div role="group" aria-label={kind === "candles" ? "Candle interval" : "Chart range"}
      className="glass-control-rail flex shrink-0 items-center gap-0.5 overflow-x-auto no-scrollbar px-1.5 py-1">
      <span className="shrink-0 px-1 text-[10px] font-semibold text-muted-foreground">
        {kind === "candles" ? "Candles" : "View"}
      </span>
      {options.map(option => (
        <button type="button" key={option.id} aria-pressed={value === option.id}
          data-testid={`${kind === "candles" ? "candle-interval" : "chart-range"}-${option.id}`}
          title={kind === "candles" ? `Each candle: ${option.label} (m = minutes, M = months)` : `Visible history: ${option.label}`}
          onClick={() => onChange(option.id)}
          className={`shrink-0 rounded border px-2 py-1 text-[11px] font-semibold ${
            value === option.id ? "border-green-500/40 bg-green-500/20 text-green-400"
              : "border-transparent text-muted-foreground hover:bg-white/5 hover:text-foreground"
          }`}>{option.label}</button>
      ))}
    </div>
  );
}
