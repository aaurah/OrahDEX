export const CANDLE_INTERVALS = [
  { id: "1m", label: "1m", seconds: 60 }, { id: "3m", label: "3m", seconds: 180 },
  { id: "5m", label: "5m", seconds: 300 }, { id: "15m", label: "15m", seconds: 900 },
  { id: "30m", label: "30m", seconds: 1800 }, { id: "1h", label: "1h", seconds: 3600 },
  { id: "2h", label: "2h", seconds: 7200 }, { id: "4h", label: "4h", seconds: 14400 },
  { id: "6h", label: "6h", seconds: 21600 }, { id: "12h", label: "12h", seconds: 43200 },
  { id: "1d", label: "1D", seconds: 86400 }, { id: "3d", label: "3D", seconds: 259200 },
  { id: "1w", label: "1W", seconds: 604800 }, { id: "1M", label: "1M", seconds: 2592000 },
];
export const CHART_RANGES = ["1D", "1W", "1M", "3M", "6M", "1Y", "2Y", "5Y", "10Y", "All"] as const;
export type ChartRange = typeof CHART_RANGES[number];
export const MAX_CHART_CANDLES = 1500;
const legacy: Record<string, { interval: string; range: ChartRange }> = {
  "1Y": { interval: "1d", range: "1Y" }, "2Y": { interval: "1w", range: "2Y" },
  "5Y": { interval: "1w", range: "5Y" }, "10Y": { interval: "1M", range: "10Y" },
  All: { interval: "1M", range: "All" },
};
export function readChartPreferences(savedInterval: string | null, savedRange: string | null) {
  const old = savedInterval ? legacy[savedInterval] : undefined;
  const interval = old?.interval ?? (CANDLE_INTERVALS.some(item => item.id === savedInterval) ? savedInterval! : "1h");
  const range: ChartRange = CHART_RANGES.includes(savedRange as ChartRange)
    ? savedRange as ChartRange : old?.range ?? "1D";
  return { interval, range };
}
export function chartRangeBounds(range: ChartRange, now = Date.now() / 1000) {
  now = Math.floor(now);
  if (range === "All") return null;
  if (range === "1D" || range === "1W") return { from: now - (range === "1D" ? 1 : 7) * 86400, to: now };
  const months = range.endsWith("Y") ? Number.parseInt(range) * 12 : Number.parseInt(range);
  const end = new Date(now * 1000);
  const start = new Date(end);
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
  start.setUTCDate(Math.min(end.getUTCDate(), lastDay));
  return { from: start.getTime() / 1000, to: now };
}
export function chartFetchPlan(interval: string, range: ChartRange, now = Date.now() / 1000) {
  const candle = CANDLE_INTERVALS.find(item => item.id === interval) ?? CANDLE_INTERVALS.find(item => item.id === "1h")!;
  const bounds = chartRangeBounds(range, now);
  const required = bounds ? Math.ceil((bounds.to - bounds.from) / candle.seconds) + 2 : MAX_CHART_CANDLES;
  return {
    interval: candle.id, required, limit: Math.min(MAX_CHART_CANDLES, Math.max(2, required)),
    candleSeconds: candle.seconds,
    limited: range === "All" || required > MAX_CHART_CANDLES,
    shorterThanCandle: Boolean(bounds && bounds.to - bounds.from < candle.seconds),
  };
}

export interface LivePriceCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

function candleBucket(time: number, interval: string): { start: number; end: number } {
  if (interval === "1M") {
    const date = new Date(time * 1000);
    const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
    const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000;
    return { start, end };
  }

  const candle = CANDLE_INTERVALS.find(item => item.id === interval)
    ?? CANDLE_INTERVALS.find(item => item.id === "1h")!;
  const anchor = interval === "1w" ? 4 * 86400 : 0; // Monday 00:00 UTC
  const start = Math.floor((time - anchor) / candle.seconds) * candle.seconds + anchor;
  return { start, end: start + candle.seconds };
}

/**
 * Keep the live quote on the current candle timestamp. If stored history is
 * stale, append a zero-volume live candle instead of rewriting an old candle.
 */
export function mergeLivePriceCandle<T extends LivePriceCandle>(
  candles: T[],
  livePrice: number,
  interval: string,
  now = Date.now() / 1000,
): T[] {
  if (!candles.length || !Number.isFinite(livePrice) || livePrice <= 0 || !Number.isFinite(now)) {
    return candles;
  }

  const { start, end } = candleBucket(now, interval);
  const last = candles[candles.length - 1];
  const lastTime = Number(last.time);

  if (lastTime >= start && lastTime < end) {
    return [
      ...candles.slice(0, -1),
      {
        ...last,
        close: livePrice,
        high: Math.max(last.high, livePrice),
        low: Math.min(last.low, livePrice),
      },
    ];
  }

  // Avoid inserting a current point before an invalid future-dated candle.
  if (lastTime >= end) return candles;

  return [
    ...candles,
    {
      ...last,
      time: start,
      open: livePrice,
      high: livePrice,
      low: livePrice,
      close: livePrice,
      volume: 0,
    },
  ];
}

export function chartHistoryNotice(
  interval: string,
  range: ChartRange,
  candleCount: number,
  firstCandleTime: number | null,
  now = Date.now() / 1000,
): string | null {
  const plan = chartFetchPlan(interval, range, now);
  if (plan.shorterThanCandle) {
    return "This view is shorter than one candle. Choose a wider view or smaller candles.";
  }

  // A long-range preset is only limited when the API actually fills the
  // request. Sparse history below the cap should not look like an error.
  if (plan.limited && candleCount >= plan.limit) {
    return `History limit: ${plan.limit.toLocaleString()} recent ${interval} candles. The selected view may not be fully covered; candle size stays unchanged.`;
  }

  const bounds = chartRangeBounds(range, now);
  const partial = bounds &&
    candleCount > 0 &&
    firstCandleTime !== null &&
    firstCandleTime > bounds.from + plan.candleSeconds;
  return partial ? "Available history is shorter than this view; showing the available candles." : null;
}

export function visibleChartRange(times: number[], range: ChartRange, now = Date.now() / 1000) {
  const bounds = chartRangeBounds(range, now);
  if (!bounds || times.length < 2) return null;
  const from = Math.max(bounds.from, times[0]);
  const to = times[times.length - 1];
  return Number.isFinite(from) && Number.isFinite(to) && from < to ? { from, to } : null;
}
