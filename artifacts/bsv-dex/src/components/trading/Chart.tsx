import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  createChart, ColorType, PriceScaleMode,
  CandlestickSeries, HistogramSeries, LineSeries, AreaSeries, BarSeries,
  CrosshairMode,
} from 'lightweight-charts';
import type { Candle } from '@workspace/api-client-react';
import { useThemeStore } from '@/store/useThemeStore';
import { useSettingsStore } from '@/store/useSettingsStore';
import { CANDLE_INTERVALS, chartFetchPlan, chartCandlesForSource, visibleChartRange, type ChartRange } from "@/lib/chartTimeframes";
import { ChartTimeControls } from "./ChartTimeControls";
import {
  Maximize2, ZoomIn, ZoomOut, AlignCenter,
  Camera, ChevronDown, ChevronUp,
  TrendingUp, BarChart2, Pencil, Undo2, Redo2, Trash2, X,
} from 'lucide-react';
import { useChartDrawings } from "./useChartDrawings";
import { ChartDrawingSurface } from "./ChartDrawingSurface";
import { API_BASE } from "@/lib/api";
import {
  CHART_DRAWING_COLORS,
  CHART_DRAWING_TOOLS,
  type ChartDrawing,
  type ChartDrawingTool,
} from "./chartDrawingTypes";


/* ── Types ──────────────────────────────────────────────────────────────── */
type ChartType = 'candle' | 'heikinashi' | 'bar' | 'line' | 'area' | 'baseline';
type SubIndicator = 'none' | 'rsi' | 'macd' | 'stoch' | 'cci' | 'williams';

interface ChartProps {
  tradeRevision?: string;
  symbol?: string;
  data?: Candle[];
  interval?: string;
  onIntervalChange?: (interval: string) => void;
  range?: ChartRange;
  onRangeChange?: (range: ChartRange) => void;
  hideIntervalBar?: boolean;
  candleControls?: ReactNode;
  subIndicator?: SubIndicator;
  externalDataOnly?: boolean;
  externalDataLoading?: boolean;
  confirmedTradesOnly?: boolean;
  dataSourceLabel?: string;
  dataSourceTitle?: string;
  livePriceIsConfirmed?: boolean;
  disableAutoInterval?: boolean;
  livePrice?: number;
  liveChangePercent?: number;
}

function normalizeCandleRows(input: unknown): Candle[] {
  if (!Array.isArray(input)) return [];

  const unique = new Map<number, Candle>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const rawTime = Number(row.time);
    const time = Math.floor(rawTime > 1_000_000_000_000 ? rawTime / 1000 : rawTime);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = row.volume == null ? 0 : Number(row.volume);

    if (
      !Number.isSafeInteger(time) ||
      time <= 1_000_000_000 ||
      ![open, high, low, close, volume].every(Number.isFinite) ||
      Math.min(open, high, low, close) <= 0 ||
      high < Math.max(open, close) ||
      low > Math.min(open, close) ||
      volume < 0
    ) {
      continue;
    }

    unique.set(time, { time, open, high, low, close, volume } as Candle);
  }

  return [...unique.values()].sort((a, b) => Number(a.time) - Number(b.time));
}

function sameCandleRows(first: Candle[], second: Candle[]): boolean {
  return first.length === second.length && first.every((candle, index) => {
    const other = second[index];
    return !!other &&
      Number(candle.time) === Number(other.time) &&
      candle.open === other.open &&
      candle.high === other.high &&
      candle.low === other.low &&
      candle.close === other.close &&
      (Number((candle as any).volume) || 0) === (Number((other as any).volume) || 0);
  });
}

function isNumericVisibleRange(value: unknown): value is { from: number; to: number } {
  if (!value || typeof value !== "object") return false;
  const range = value as { from?: unknown; to?: unknown };
  return typeof range.from === "number" &&
    Number.isFinite(range.from) &&
    typeof range.to === "number" &&
    Number.isFinite(range.to) &&
    range.from < range.to;
}

function isSameVisibleRange(
  first: { from: number; to: number },
  second: { from: number; to: number },
): boolean {
  return Math.abs(first.from - second.from) < 1 &&
    Math.abs(first.to - second.to) < 1;
}

/* ── Intervals ──────────────────────────────────────────────────────────── */
const INTERVALS = CANDLE_INTERVALS;

/* Map long-range presets → actual API interval + candle limit */
const RANGE_PRESET_MAP: Record<string, { apiInterval: string; limit: number }> = {
  '1Y':  { apiInterval: '1d', limit: 365 },
  '2Y':  { apiInterval: '1w', limit: 104 },
  '5Y':  { apiInterval: '1w', limit: 261 },
  '10Y': { apiInterval: '1M', limit: 120 },
  'All': { apiInterval: '1M', limit: 1500 },
};

/* ── Chart type definitions ─────────────────────────────────────────────── */
const CHART_TYPES: { id: ChartType; label: string; svg: string }[] = [
  { id: 'candle',      label: 'Candlestick',  svg: 'M5,2 L5,5 M5,9 L5,12 M3,5 L7,5 L7,9 L3,9 Z' },
  { id: 'heikinashi',  label: 'Heikin Ashi',  svg: 'M5,1 L5,4 M5,10 L5,13 M3,4 L7,4 L7,10 L3,10 Z' },
  { id: 'bar',         label: 'Bar',          svg: 'M7,2 L7,12 M7,4 L4,4 M7,9 L10,9' },
  { id: 'line',        label: 'Line',         svg: 'M1,10 L4,6 L7,8 L10,4 L13,5' },
  { id: 'area',        label: 'Area',         svg: 'M1,10 L4,6 L7,8 L10,4 L13,5 L13,12 L1,12 Z' },
  { id: 'baseline',    label: 'Baseline',     svg: 'M1,7 L13,7 M1,10 C3,8 5,5 7,7 C9,9 11,5 13,6' },
];

/* ── Overlay indicator definitions ─────────────────────────────────────── */
const OVERLAY_INDICATORS = [
  { id: 'ma7',    label: 'MA7',    color: '#f59e0b', type: 'sma', period: 7 },
  { id: 'ma25',   label: 'MA25',   color: '#3b82f6', type: 'sma', period: 25 },
  { id: 'ma99',   label: 'MA99',   color: '#ef4444', type: 'sma', period: 99 },
  { id: 'ema12',  label: 'EMA12',  color: '#a78bfa', type: 'ema', period: 12 },
  { id: 'ema26',  label: 'EMA26',  color: '#fb923c', type: 'ema', period: 26 },
  { id: 'ema50',  label: 'EMA50',  color: '#34d399', type: 'ema', period: 50 },
  { id: 'ema200', label: 'EMA200', color: '#f472b6', type: 'ema', period: 200 },
  { id: 'vwap',   label: 'VWAP',   color: '#22d3ee', type: 'vwap', period: 0 },
  { id: 'bb',     label: 'BB',     color: '#94a3b8', type: 'bb', period: 20 },
] as const;

const SUB_INDICATORS: { id: SubIndicator; label: string }[] = [
  { id: 'none',     label: 'None' },
  { id: 'rsi',      label: 'RSI' },
  { id: 'macd',     label: 'MACD' },
  { id: 'stoch',    label: 'Stoch' },
  { id: 'cci',      label: 'CCI' },
  { id: 'williams', label: '%R' },
];

const USD_QUOTES = new Set(['USDT','USDC','USD','BUSD','TUSD','USDD','DAI','FDUSD']);

/* ── Theme colours ──────────────────────────────────────────────────────── */
function getChartColors(theme: string) {
  const dark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const eff  = theme === 'system' ? (dark ? 'dark' : 'light') : theme;
  switch (eff) {
    case 'amoled': return { bg:'#000000', text:'#d1d5db', grid:'#0b0b0b', border:'#171717', cross:'#000000', subBg:'#010101' };
    case 'light':  return { bg:'#ffffff', text:'#374151', grid:'#e5e7eb', border:'#d1d5db', cross:'#ffffff', subBg:'#f9fafb' };
    default:       return { bg:'#0d1117', text:'#848e9c', grid:'#1a2030', border:'#2b3139', cross:'#0d1117', subBg:'#0b0f18' };
  }
}

/* ── Math Utilities ─────────────────────────────────────────────────────── */
function sma(data: number[], period: number): (number | null)[] {
  return data.map((_, i) => {
    if (i < period - 1) return null;
    return data.slice(i - period + 1, i + 1).reduce((a, b) => a + b, 0) / period;
  });
}

function ema(data: number[], period: number): (number | null)[] {
  const k = 2 / (period + 1);
  const result: (number | null)[] = [];
  let val: number | null = null;
  for (let i = 0; i < data.length; i++) {
    if (i < period - 1) { result.push(null); continue; }
    if (val === null) { val = data.slice(0, period).reduce((a, b) => a + b, 0) / period; }
    else              { val = data[i] * k + val * (1 - k); }
    result.push(val);
  }
  return result;
}

function calcRsi(closes: number[], period = 14): (number | null)[] {
  const result: (number | null)[] = new Array(period).fill(null);
  const gains: number[] = [], losses: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gains.push(Math.max(d, 0));
    losses.push(Math.max(-d, 0));
  }
  let ag = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let al = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;
  result.push(100 - 100 / (1 + ag / (al || 1e-10)));
  for (let i = period + 1; i < closes.length; i++) {
    ag = (ag * (period - 1) + gains[i - 1]) / period;
    al = (al * (period - 1) + losses[i - 1]) / period;
    result.push(100 - 100 / (1 + ag / (al || 1e-10)));
  }
  return result;
}

function calcMacd(closes: number[], fast = 12, slow = 26, signal = 9) {
  const emaF = ema(closes, fast);
  const emaS = ema(closes, slow);
  const macdLine = emaF.map((f, i) => f != null && emaS[i] != null ? f - emaS[i]! : null);
  const macdVals = macdLine.filter(v => v != null) as number[];
  const sigVals  = ema(macdVals, signal);
  let si = 0;
  const sigAligned = macdLine.map(m => m != null ? (sigVals[si++] ?? null) : null);
  const hist = macdLine.map((m, i) => m != null && sigAligned[i] != null ? m - sigAligned[i]! : null);
  return { macd: macdLine, signal: sigAligned, hist };
}

function calcBB(closes: number[], period = 20, mult = 2) {
  const mid = sma(closes, period);
  const upper: (number | null)[] = [], lower: (number | null)[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (mid[i] == null) { upper.push(null); lower.push(null); continue; }
    const sl  = closes.slice(i - period + 1, i + 1);
    const mn  = mid[i]!;
    const std = Math.sqrt(sl.reduce((s, v) => s + (v - mn) ** 2, 0) / period) * mult;
    upper.push(mn + std);
    lower.push(mn - std);
  }
  return { upper, middle: mid, lower };
}

function calcVwap(candles: Candle[]): (number | null)[] {
  let cpv = 0, cv = 0;
  return candles.map(c => {
    const vol = (c as any).volume ?? 0;
    cpv += ((c.high + c.low + c.close) / 3) * vol;
    cv  += vol;
    return cv > 0 ? cpv / cv : null;
  });
}

function calcStoch(candles: Candle[], kPeriod = 14, kSmooth = 3, dSmooth = 3) {
  const rawK: (number | null)[] = candles.map((_, i) => {
    if (i < kPeriod - 1) return null;
    const sl = candles.slice(i - kPeriod + 1, i + 1);
    const lo = Math.min(...sl.map(c => c.low));
    const hi = Math.max(...sl.map(c => c.high));
    return hi === lo ? 50 : ((candles[i].close - lo) / (hi - lo)) * 100;
  });
  const rawKVals = rawK.filter(v => v != null) as number[];
  const smoothK  = sma(rawKVals, kSmooth);
  let si = 0;
  const kLine = rawK.map(v => v != null ? (smoothK[si++] ?? null) : null);
  const kForD  = kLine.filter(v => v != null) as number[];
  const dVals  = sma(kForD, dSmooth);
  let di = 0;
  const dLine = kLine.map(v => v != null ? (dVals[di++] ?? null) : null);
  return { k: kLine, d: dLine };
}

function calcCci(candles: Candle[], period = 20): (number | null)[] {
  return candles.map((_, i) => {
    if (i < period - 1) return null;
    const sl  = candles.slice(i - period + 1, i + 1);
    const tps = sl.map(c => (c.high + c.low + c.close) / 3);
    const smaV = tps.reduce((a, b) => a + b, 0) / period;
    const md   = tps.reduce((a, b) => a + Math.abs(b - smaV), 0) / period;
    return md === 0 ? 0 : (tps[tps.length - 1] - smaV) / (0.015 * md);
  });
}

function calcWilliams(candles: Candle[], period = 14): (number | null)[] {
  return candles.map((_, i) => {
    if (i < period - 1) return null;
    const sl = candles.slice(i - period + 1, i + 1);
    const hi = Math.max(...sl.map(c => c.high));
    const lo = Math.min(...sl.map(c => c.low));
    return hi === lo ? -50 : ((hi - candles[i].close) / (hi - lo)) * -100;
  });
}

function computeHeikinAshi(candles: Candle[]): Candle[] {
  const result: Candle[] = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i], prev = result[i - 1];
    const haClose = (c.open + c.high + c.low + c.close) / 4;
    const haOpen  = prev ? (prev.open + prev.close) / 2 : (c.open + c.close) / 2;
    result.push({ ...c, open: haOpen, high: Math.max(c.high, haOpen, haClose), low: Math.min(c.low, haOpen, haClose), close: haClose });
  }
  return result;
}

/* ── Zoom-adaptive interval helpers ────────────────────────────────────── */
const INTERVAL_SECONDS: [number, string][] = [
  [60,      '1m'],
  [180,     '3m'],
  [300,     '5m'],
  [900,     '15m'],
  [1800,    '30m'],
  [3600,    '1h'],
  [7200,    '2h'],
  [14400,   '4h'],
  [21600,   '6h'],
  [43200,   '12h'],
  [86400,   '1d'],
  [259200,  '3d'],
  [604800,  '1w'],
  [2592000, '1M'],
];

/** Pick the interval that would give ~150 candles for a given visible span (seconds). */
function bestIntervalForSpan(spanSec: number): string {
  const target = spanSec / 150;
  for (const [secs, iv] of INTERVAL_SECONDS) {
    if (target <= secs) return iv;
  }
  return '1M';
}

/* ── Adaptive precision ─────────────────────────────────────────────────── */
function priceFormat(price: number) {
  const p = price > 0 && price < 0.000001 ? Math.min(16, Math.ceil(-Math.log10(price)) + 3)
    : price < 0.001 ? 8 : price < 0.1 ? 6 : price < 1 ? 4 : price < 100 ? 2 : 1;
  const m = 10 ** -p;
  return { type: 'price' as const, precision: p, minMove: m };
}

function fmtPrice(v: number, price: number): string {
  const dp = priceFormat(price).precision;
  return v.toLocaleString(undefined, { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/* ══════════════════════════════════════════════════════════════════════════
   ORAHCHART — Maximum Features Edition
══════════════════════════════════════════════════════════════════════════ */
function OrahChart({
  symbol = 'BSV/USDT',
  interval = '1h',
  onIntervalChange,
  range = "All",
  onRangeChange,
  subIndicator: subIndicatorProp,
  hideIntervalBar,
  candleControls,
  data: fallbackData,
  externalDataOnly = false,
  externalDataLoading = false,
  confirmedTradesOnly = false,
  dataSourceLabel,
  dataSourceTitle,
  livePriceIsConfirmed,
  disableAutoInterval = true,
  tradeRevision,
  livePrice: livePriceProp,
  liveChangePercent: liveChangePercentProp,
}: ChartProps) {
  const mainRef   = useRef<HTMLDivElement>(null);
  const subRef    = useRef<HTMLDivElement>(null);
  const chartRef  = useRef<ReturnType<typeof createChart> | null>(null);
  const subChartRef = useRef<ReturnType<typeof createChart> | null>(null);
  const wrapRef   = useRef<HTMLDivElement>(null);
  const fullscreenSlotRef = useRef<HTMLDivElement>(null);
  const [fullscreenHost, setFullscreenHost] = useState<HTMLDivElement | null>(null);
  const touchScrubbingRef = useRef(false);
  const lastTouchCandleRef = useRef<number | null>(null);
  const lastFeedbackAtRef = useRef(0);
  const audioContextRef = useRef<AudioContext | null>(null);
  const candlePulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /* Always-current candles ref so crosshair callback never goes stale */
  const candlesRef = useRef<Candle[]>([]);
  /* Always-current display candles ref for live last-bar updates */
  const displayCandlesRef = useRef<Candle[]>([]);
  const lastFitKeyRef = useRef('');
  const fitAfterIntervalDataRef = useRef(true);
  const fitPendingRef = useRef(false);

  /* series refs */
  const priceSeriesRef   = useRef<any>(null);
  const volSeriesRef     = useRef<any>(null);
  const ma7Ref   = useRef<any>(null);
  const ma25Ref  = useRef<any>(null);
  const ma99Ref  = useRef<any>(null);
  const ema12Ref = useRef<any>(null);
  const ema26Ref = useRef<any>(null);
  const ema50Ref = useRef<any>(null);
  const ema200Ref= useRef<any>(null);
  const vwapRef  = useRef<any>(null);
  const bbUpperRef = useRef<any>(null);
  const bbMidRef   = useRef<any>(null);
  const bbLowerRef = useRef<any>(null);
  /* sub indicator refs */
  const subLine1Ref = useRef<any>(null);
  const subLine2Ref = useRef<any>(null);
  const subHistRef  = useRef<any>(null);

  /* zoom-adaptive refs */
  const zoomRangeRef        = useRef<{ from: number; to: number } | null>(null);
  const autoIntervalRef     = useRef(false);
  const zoomTimerRef2       = useRef<ReturnType<typeof setTimeout> | null>(null);
  const effectiveIntervalRef = useRef(interval);
  const syncingTimeRangeRef = useRef(false);
  const candleRequestVersionRef = useRef(0);
  const priceScaleGestureRef = useRef<{
    pointerId: number;
    startY: number;
    startX: number;
    height: number;
    range: { from: number; to: number };
  } | null>(null);
  const priceAxisTapRef = useRef<{ at: number; x: number; y: number } | null>(null);

  const { theme } = useThemeStore();
  const fullscreenBg = getChartColors(theme).bg;
  const { showTradingViewWatermark } = useSettingsStore();
  const [candles, setCandles]     = useState<Candle[]>([]);
  const [loading, setLoading]     = useState(true);
  const [chartType, setChartType] = useState<ChartType>(() => {
    const saved = localStorage.getItem('orahdex-chart-type') as ChartType | null;
    return saved && ['candle','heikinashi','bar','line','area','baseline'].includes(saved) ? saved : 'candle';
  });
  const [subInd, setSubInd]       = useState<SubIndicator>(subIndicatorProp ?? 'none');
  const [activeOverlays, setActiveOverlays] = useState<Set<string>>(new Set());
  const [showIndicatorPanel, setShowIndicatorPanel] = useState(false);
  const [showDrawingTools, setShowDrawingTools] = useState(false);
  const [activeDrawingTool, setActiveDrawingTool] = useState<ChartDrawingTool>("select");
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [drawingStyle, setDrawingStyle] = useState<Pick<ChartDrawing, "color" | "width" | "dashed">>({
    color: "#f59e0b",
    width: 2,
    dashed: false,
  });

  /* Persist chart type across refreshes */
  useEffect(() => { localStorage.setItem('orahdex-chart-type', chartType); }, [chartType]);

  // Sync external subIndicator prop → internal state (allows parent to control it)
  useEffect(() => {
    if (subIndicatorProp) setSubInd(subIndicatorProp);
  }, [subIndicatorProp]);
  const [autoInterval, setAutoInterval] = useState<string | null>(null);
  const [showVol, setShowVol]     = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [chartReady, setChartReady] = useState(false);
  const [subReady, setSubReady]   = useState(false);
  const {
    drawings,
    drawingsReady,
    canUndo,
    canRedo,
    commitDrawings,
    updateDrawing,
    deleteDrawing,
    undo: undoDrawing,
    redo: redoDrawing,
    clearDrawings,
  } = useChartDrawings(symbol);
  const [hoverInfo, setHoverInfo] = useState<{ o:number;h:number;l:number;c:number;v:number;t:number } | null>(null);
  const [candleStepPulse, setCandleStepPulse] = useState(false);
  const [ticker, setTicker]       = useState<{ last: number; change: number; high: number; low: number; vol: number; confirmed: boolean } | null>(null);
  const [candlePriceSource, setCandlePriceSource] = useState("");
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const getCandleAudioContext = () => {
    if (typeof window === 'undefined') return null;
    const AudioContextConstructor = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioContextConstructor) return null;
    if (!audioContextRef.current) audioContextRef.current = new AudioContextConstructor();
    return audioContextRef.current;
  };
  const unlockCandleAudio = () => {
    const context = getCandleAudioContext();
    if (context?.state === 'suspended') void context.resume().catch(() => {});
  };
  const playCandleSound = () => {
    const context = audioContextRef.current;
    if (!context || context.state === 'closed') return;
    const play = () => {
      if (context.state !== 'running') return;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const now = context.currentTime;
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(740, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.08, now + 0.003);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.035);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(now);
      oscillator.stop(now + 0.04);
    };
    if (context.state === 'running') play();
    else void context.resume().then(play).catch(() => {});
  };

  /* Keep effectiveIntervalRef current; reset autoInterval on parent-driven interval change */
  const effectiveInterval = autoInterval ?? interval;
  useEffect(() => { effectiveIntervalRef.current = effectiveInterval; }, [effectiveInterval]);
  useEffect(() => {
    setAutoInterval(null);
    autoIntervalRef.current = false;
    zoomRangeRef.current = null;
    fitAfterIntervalDataRef.current = true;
    candleRequestVersionRef.current += 1;
    if (zoomTimerRef2.current) clearTimeout(zoomTimerRef2.current);
  }, [interval, range]);
  useEffect(() => {
    if (!fullscreen) return;
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFullscreen(false);
    };
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [fullscreen]);
  useEffect(() => {
    const slot = fullscreenSlotRef.current;
    if (!slot) return;
    const host = document.createElement('div');
    Object.assign(host.style, {
      position: 'relative',
      width: '100%',
      height: '100%',
      minWidth: '0',
      minHeight: '0',
      overflow: 'hidden',
    });
    slot.appendChild(host);
    setFullscreenHost(host);
    return () => {
      host.remove();
    };
  }, []);
  useEffect(() => {
    const host = fullscreenHost;
    const slot = fullscreenSlotRef.current;
    if (!host || !slot) return;
    if (fullscreen) {
      Object.assign(host.style, {
        position: 'fixed',
        inset: '0',
        zIndex: '2147483000',
        width: '100vw',
        height: '100vh',
        minWidth: '0',
        minHeight: '0',
        overflow: 'hidden',
        backgroundColor: fullscreenBg,
      });
      host.style.height = '100dvh';
      document.body.appendChild(host);
    } else {
      Object.assign(host.style, {
        position: 'relative',
        inset: 'auto',
        zIndex: 'auto',
        width: '100%',
        height: '100%',
        minWidth: '0',
        minHeight: '0',
        overflow: 'hidden',
        backgroundColor: 'transparent',
      });
      slot.appendChild(host);
    }
  }, [fullscreenHost, fullscreen, fullscreenBg]);
  useEffect(() => () => {
    if (candlePulseTimerRef.current) clearTimeout(candlePulseTimerRef.current);
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      void audioContextRef.current.close().catch(() => {});
    }
  }, []);

  /* parsed symbol */
  const parts = useMemo(() => {
    const clean = symbol.replace(/-PERP|PERP/gi, '');
    const p = clean.split(/[\/\-]/);
    return { base: p[0] ?? 'BSV', quote: p[1] ?? 'USDT' };
  }, [symbol]);
  const candleSymbol = useMemo(() => symbol.replace(/-PERP$/i, ''), [symbol]);
  const isUsd = USD_QUOTES.has(parts.quote.toUpperCase());
  const pPrefix = isUsd ? '$' : '';
  const pSuffix = isUsd ? '' : ` ${parts.quote}`;

  /* ── Fetch candles ──────────────────────────────────────────────────── */
  const fetchCandles = useCallback(async () => {
    const requestVersion = ++candleRequestVersionRef.current;
    try {
      const plan = chartFetchPlan(interval, range);
      const apiInterval = plan.interval;
      const limit = plan.limit;
      // Use the same candle feed for all chart presets. The separate history
      // endpoint can return a shorter range than the regular 1M candles feed.
      const url = `${API_BASE}/markets/${encodeURIComponent(candleSymbol)}/candles?interval=${apiInterval}&limit=${limit}`;
      const res = await fetch(url);
      if (!res.ok) return;
      const raw = await res.json();
      if (requestVersion !== candleRequestVersionRef.current) return;
      const arr = Array.isArray(raw) ? raw : raw?.candles;
      const sorted = normalizeCandleRows(arr);
      setCandlePriceSource(res.headers.get("X-Candle-Source") ?? "");
      setCandles(sorted);
    } catch (_) {}
    finally {
      if (requestVersion === candleRequestVersionRef.current) setLoading(false);
    }
  }, [candleSymbol, interval, range]);

  const fetchTicker = useCallback(async () => {
    try {
      const r = await fetch(`${API_BASE}/markets/${encodeURIComponent(candleSymbol)}/ticker`);
      if (!r.ok) return;
      const t = await r.json();
      const last = Number(t?.lastPrice);
      if (!Number.isFinite(last) || last <= 0) return;
      const open = Number(t?.openPrice);
      const rawChange = Number(t?.priceChangePercent);
      const rawHigh = Number(t?.highPrice);
      const rawLow = Number(t?.lowPrice);
      const rawVolume = Number(t?.volume);
      const change = Number.isFinite(rawChange)
        ? rawChange
        : Number.isFinite(open) && open > 0 ? ((last - open) / open) * 100 : 0;
      setTicker({
        last,
        confirmed: t?.priceSource === "orahdex-confirmed-fills",
        change: Number.isFinite(change) ? change : 0,
        high: Number.isFinite(rawHigh) && rawHigh > 0 ? rawHigh : last,
        low: Number.isFinite(rawLow) && rawLow > 0 ? rawLow : last,
        vol: Number.isFinite(rawVolume) && rawVolume >= 0 ? rawVolume : 0,
      });
    } catch (_) {}
  }, [candleSymbol]);

  /**
   * Zoom-triggered fetch: loads candles at `iv` without clearing existing data,
   * then restores `restoreRange` after the chart updates.
   */
  const fetchForZoom = useCallback(async (iv: string, restoreRange: { from: number; to: number }) => {
    const requestVersion = ++candleRequestVersionRef.current;
    try {
      const preset = RANGE_PRESET_MAP[iv];
      const apiIv  = preset ? preset.apiInterval : iv;
      const lim    = preset ? preset.limit : ['1d','3d','1w','1M'].includes(iv) ? 300 : 500;
      const url = `${API_BASE}/markets/${encodeURIComponent(candleSymbol)}/candles?interval=${apiIv}&limit=${lim}`;
      const res = await fetch(url);
      if (!res.ok) return;
      const raw = await res.json();
      if (requestVersion !== candleRequestVersionRef.current) return;
      const arr = Array.isArray(raw) ? raw : raw?.candles;
      const sorted = normalizeCandleRows(arr);
      setCandlePriceSource(res.headers.get("X-Candle-Source") ?? "");
      /* Mark that the next updatePriceSeries should restore range, not fitContent */
      zoomRangeRef.current  = restoreRange;
      autoIntervalRef.current = true;
      setAutoInterval(iv);
      setCandles(sorted);
    } catch (_) {}
  }, [candleSymbol]);

  useEffect(() => {
    setTicker(null); setHoverInfo(null);
    setCandlePriceSource("");
    if (timerRef.current) clearInterval(timerRef.current);
    if (!externalDataOnly) {
      setLoading(true);
      setCandles([]);
      fetchCandles();
      fetchTicker();
      timerRef.current = setInterval(() => {
        fetchCandles();
        fetchTicker();
      }, 30_000);
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [fetchCandles, fetchTicker, externalDataOnly]);

  const lastTradeRevisionRef = useRef("");
  useEffect(() => {
    if (externalDataOnly || !tradeRevision) return;
    const revision = `${candleSymbol}:${tradeRevision}`;
    if (lastTradeRevisionRef.current === revision) return;
    lastTradeRevisionRef.current = revision;
    // Existing recent-trade polling detects a fill; refresh its candle without
    // increasing the frequency of provider/history polling.
    void fetchCandles();
  }, [tradeRevision, candleSymbol, fetchCandles, externalDataOnly]);

  /* Mobile owns candle fetching. Accept only complete, ordered OHLC rows and
     never clear the last good chart merely because a refetch is in flight. */
  const normalizedExternalCandles = useMemo(
    () => externalDataOnly ? normalizeCandleRows(fallbackData) : [],
    [externalDataOnly, fallbackData],
  );
  const externalCandlesReady = useMemo(() => {
    if (!externalDataOnly) return true;
    if (externalDataLoading || normalizedExternalCandles.length < 1 ||
        candles.length !== normalizedExternalCandles.length) return false;
    const currentFirst = Number(candles[0]?.time);
    const currentLast = Number(candles[candles.length - 1]?.time);
    const nextFirst = Number(normalizedExternalCandles[0]?.time);
    const nextLast = Number(normalizedExternalCandles[normalizedExternalCandles.length - 1]?.time);
    return currentFirst === nextFirst && currentLast === nextLast;
  }, [candles, externalDataLoading, externalDataOnly, normalizedExternalCandles]);

  useEffect(() => {
    if (!externalDataOnly || !Array.isArray(fallbackData)) return;
    if (externalDataLoading) {
      setLoading(true);
      return;
    }
    const next = normalizedExternalCandles;
    if (next.length >= 1) {
      setCandles(current => sameCandleRows(current, next) ? current : next);
    } else {
      setCandles(current => current.length === 0 ? current : []);
    }
    setLoading(false);
  }, [externalDataOnly, externalDataLoading, fallbackData, normalizedExternalCandles, symbol, interval]);

  /* When the API fetch completes with no data, fall back to the provided candles */
  useEffect(() => {
    if (!externalDataOnly && candlePriceSource !== "orahdex-confirmed-fills" && !loading && candles.length === 0 && fallbackData && fallbackData.length > 0) {
      const normalized = normalizeCandleRows(fallbackData);
      if (normalized.length) setCandles(normalized);
    }
  }, [externalDataOnly, candlePriceSource, loading, candles.length, fallbackData]);

  /* Keep candlesRef always current so crosshair callback is never stale */
  useEffect(() => { candlesRef.current = candles; }, [candles]);

  /* ── Computed indicator data ────────────────────────────────────────── */
  const executionOnly = confirmedTradesOnly || (!externalDataOnly && candlePriceSource === "orahdex-confirmed-fills");
  const livePrice = executionOnly
    ? candles[candles.length - 1]?.close ?? (ticker?.confirmed ? ticker.last : 0)
    : Number.isFinite(livePriceProp) && Number(livePriceProp) > 0
    ? Number(livePriceProp)
    : ticker?.last ?? 0;
  const sourceLabel = `${dataSourceLabel ?? ""} ${candlePriceSource}`.toLowerCase();
  const hasReferenceHistory = sourceLabel.includes("reference");
  const shouldUseConfirmedFillAsCurrentCandle = livePriceIsConfirmed ?? ticker?.confirmed ?? false;
  const candleLivePrice = hasReferenceHistory && shouldUseConfirmedFillAsCurrentCandle ? 0 : livePrice;
  const chartCandles = useMemo(
    () => chartCandlesForSource(candles, candleLivePrice, effectiveInterval, executionOnly),
    [candles, candleLivePrice, effectiveInterval, executionOnly],
  );
  const closes  = useMemo(() => chartCandles.map(c => c.close), [chartCandles]);
  const indicatorData = useMemo(() => {
    if (!closes.length) return {};
    return {
      ma7:    sma(closes, 7),
      ma25:   sma(closes, 25),
      ma99:   sma(closes, 99),
      ema12:  ema(closes, 12),
      ema26:  ema(closes, 26),
      ema50:  ema(closes, 50),
      ema200: ema(closes, 200),
      vwap:   calcVwap(chartCandles),
      bb:     calcBB(closes, 20, 2),
      rsi:    calcRsi(closes, 14),
      macd:   calcMacd(closes, 12, 26, 9),
      stoch:  calcStoch(chartCandles, 14, 3, 3),
      cci:    calcCci(chartCandles, 20),
      williams: calcWilliams(chartCandles, 14),
    };
  }, [closes, chartCandles]);

  /* Reject malformed OHLC, but never hide a valid execution because its
     price is far from the reference history's median. */
  const sanitizedCandles = useMemo(() => {
    if (!chartCandles.length) return chartCandles;
    // Step 1: basic validity
    const valid = chartCandles.filter(c =>
      c.open > 0 && c.close > 0 && c.high > 0 && c.low > 0 &&
      isFinite(c.open) && isFinite(c.close) && isFinite(c.high) && isFinite(c.low) &&
      c.high >= Math.max(c.open, c.close) &&
      c.low <= Math.min(c.open, c.close) &&
      Number.isFinite(Number((c as any).volume ?? 0)) &&
      Number((c as any).volume ?? 0) >= 0
    );
    return valid;
  }, [chartCandles]);

  const displayCandles = useMemo(() =>
    chartType === 'heikinashi' ? computeHeikinAshi(sanitizedCandles) : sanitizedCandles,
  [sanitizedCandles, chartType]);
  const useLogPriceScale = useMemo(() => {
    if (!['2Y', '5Y', '10Y', 'All'].includes(range) || !displayCandles.length) {
      return false;
    }

    const lowestPrice = Math.min(...displayCandles.map(candle => candle.low));
    const highestPrice = Math.max(...displayCandles.map(candle => candle.high));
    return lowestPrice > 0 && highestPrice / lowestPrice >= 10;
  }, [displayCandles, range]);

  /* Keep displayCandlesRef always current */
  useEffect(() => { displayCandlesRef.current = displayCandles; }, [displayCandles]);

  const syncTimeScaleRange = useCallback((
    source: ReturnType<typeof createChart> | null,
    target: ReturnType<typeof createChart> | null,
  ) => {
    const currentCandles = displayCandlesRef.current;
    if (!source || !target || syncingTimeRangeRef.current || currentCandles.length < 2) return;

    try {
      const sourceRange = source.timeScale().getVisibleRange();
      const targetRange = target.timeScale().getVisibleRange();
      if (!isNumericVisibleRange(sourceRange) || !isNumericVisibleRange(targetRange)) return;

      const firstTime = Number(currentCandles[0]?.time);
      const lastTime = Number(currentCandles[currentCandles.length - 1]?.time);
      if (!Number.isFinite(firstTime) || !Number.isFinite(lastTime) || firstTime >= lastTime) return;

      const from = Math.max(sourceRange.from, firstTime);
      const to = Math.min(sourceRange.to, lastTime);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return;

      const nextRange = { from, to };
      if (isSameVisibleRange(targetRange, nextRange)) return;

      syncingTimeRangeRef.current = true;
      target.timeScale().setVisibleRange(nextRange as any);
    } catch {
      // A timeframe can briefly leave one pane without a valid visible range.
    } finally {
      syncingTimeRangeRef.current = false;
    }
  }, []);

  const fitChartToData = useCallback((
    chart: ReturnType<typeof createChart> | null,
    series: { data?: () => readonly unknown[] } | null,
  ) => {
    if (!chart || typeof series?.data !== 'function') return;
    try {
      // The current visible range can be null while new interval data is being
      // laid out. Series data is the reliable signal that fitContent is safe.
      const data = series.data() as { time: number }[];
      if (!data.length) return;
      const visible = visibleChartRange(data.map(bar => Number(bar.time)), range);
      if (visible) {
        chart.timeScale().setVisibleRange({ from: visible.from as any, to: visible.to as any });
      } else {
        chart.timeScale().fitContent();
      }
    } catch {
      // Empty indicator panes have no range to fit while candle data refreshes.
    }
  }, [range]);
  const applyPendingChartFit = useCallback(() => {
    const element = mainRef.current;
    const series = priceSeriesRef.current;
    if (
      !fitPendingRef.current ||
      !element ||
      element.clientWidth <= 0 ||
      element.clientHeight <= 0 ||
      typeof series?.data !== 'function' ||
      series.data().length === 0
    ) return;

    fitChartToData(chartRef.current, series);
    fitChartToData(
      subChartRef.current,
      subLine1Ref.current ?? subLine2Ref.current ?? subHistRef.current,
    );
    fitPendingRef.current = false;
  }, [fitChartToData]);

  // Some tab layouts resize after data arrives. Keep a fit pending until the
  // chart has a real viewport, so hidden/zero-width layouts cannot strand data
  // in a narrow slice of the visible range.
  useEffect(() => {
    const element = mainRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => applyPendingChartFit());
    observer.observe(element);
    return () => observer.disconnect();
  }, [applyPendingChartFit, chartReady]);

  // Fullscreen changes the chart viewport after the browser finishes its
  // transition. Refit after that resize so candles use the newly available
  // width instead of staying compressed in the old visible range.
  useEffect(() => {
    if (!chartReady) return;
    fitPendingRef.current = true;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => applyPendingChartFit());
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [fullscreen, chartReady, applyPendingChartFit]);

  /* ── Create main chart ──────────────────────────────────────────────── */
  useEffect(() => {
    const el = mainRef.current;
    if (!el || candles.length === 0 || chartRef.current) return;
    const c = getChartColors(theme);
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: c.bg }, textColor: c.text, fontFamily: "'Inter', sans-serif", attributionLogo: showTradingViewWatermark },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      timeScale: { borderColor: c.border, timeVisible: true, secondsVisible: false },
      rightPriceScale: {
        borderColor: c.border,
        scaleMargins: { top: 0.05, bottom: 0.2 },
        minimumWidth: 72,
        mode: useLogPriceScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#4ade80', labelBackgroundColor: c.cross, style: 2, width: 1 },
        horzLine: { color: '#4ade80', labelBackgroundColor: c.cross, style: 2, width: 1 },
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
        axisDoubleClickReset: true,
      },
    });

    /* Volume series */
    const volSeries = chart.addSeries(HistogramSeries, { color: '#4ade8025', priceFormat: { type: 'volume' }, priceScaleId: 'volume' });
    chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    volSeriesRef.current = volSeries;

    /* Crosshair subscription → OHLCV hover info (uses ref to avoid stale closure) */
    chart.subscribeCrosshairMove(param => {
      if (!param.time || !param.point) { setHoverInfo(null); return; }
      const candleTime = Number(param.time);
      if (touchScrubbingRef.current && Number.isFinite(candleTime)) {
        if (lastTouchCandleRef.current !== null && candleTime !== lastTouchCandleRef.current) {
          const now = performance.now();
          if (now - lastFeedbackAtRef.current >= 80) {
            try {
              if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
                navigator.vibrate(18);
              }
            } catch {
              // Vibration is optional and unavailable in some mobile browsers.
            }
            playCandleSound();
            lastFeedbackAtRef.current = now;
          }
          setCandleStepPulse(true);
          if (candlePulseTimerRef.current) clearTimeout(candlePulseTimerRef.current);
          candlePulseTimerRef.current = setTimeout(() => setCandleStepPulse(false), 100);
        }
        lastTouchCandleRef.current = candleTime;
      }
      const live = candlesRef.current;
      const idx = live.findIndex(c => Number(c.time) === Number(param.time));
      if (idx >= 0) {
        const c = live[idx];
        setHoverInfo({ o: c.open, h: c.high, l: c.low, c: c.close, v: (c as any).volume ?? 0, t: Number(c.time) });
      }
    });

    chartRef.current = chart;
    setChartReady(true);
    return () => { chart.remove(); chartRef.current = null; setChartReady(false); };
  }, [candles.length > 0, fullscreenHost]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !chartReady) return;
    chart.priceScale('right').applyOptions({
      mode: useLogPriceScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
    });
  }, [chartReady, useLogPriceScale]);

  /* ── Create sub chart ───────────────────────────────────────────────── */
  useEffect(() => {
    const el = subRef.current;
    if (!el || subInd === 'none') { setSubReady(false); return; }
    if (subChartRef.current) return;
    const c = getChartColors(theme);
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: c.subBg }, textColor: c.text, fontFamily: "'Inter', sans-serif", attributionLogo: showTradingViewWatermark },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      timeScale: { borderColor: c.border, timeVisible: true, secondsVisible: false, visible: true },
      rightPriceScale: { borderColor: c.border, scaleMargins: { top: 0.1, bottom: 0.1 }, minimumWidth: 72 },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#4ade80', labelBackgroundColor: c.subBg, style: 2, width: 1 },
        horzLine: { color: '#4ade80', labelBackgroundColor: c.subBg, style: 2, width: 1 },
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
        axisDoubleClickReset: true,
      },
    });
    subChartRef.current = chart;

    const mainChart = chartRef.current;
    const mainTimeScale = mainChart?.timeScale();
    const subTimeScale = chart.timeScale();
    const syncMainToSub = () => syncTimeScaleRange(mainChart, chart);
    const syncSubToMain = () => syncTimeScaleRange(chart, mainChart);
    mainTimeScale?.subscribeVisibleTimeRangeChange(syncMainToSub);
    subTimeScale.subscribeVisibleTimeRangeChange(syncSubToMain);

    setSubReady(true);
    return () => {
      try { mainTimeScale?.unsubscribeVisibleTimeRangeChange(syncMainToSub); } catch (_) {}
      try { subTimeScale.unsubscribeVisibleTimeRangeChange(syncSubToMain); } catch (_) {}
      try { chart.remove(); } catch (_) {}
      if (subChartRef.current === chart) subChartRef.current = null;
      setSubReady(false);
    };
  }, [subInd !== 'none', candles.length > 0, syncTimeScaleRange, fullscreenHost]);

  /* ── Destroy sub chart when subInd = none ───────────────────────────── */
  useEffect(() => {
    if (subInd === 'none' && subChartRef.current) {
      subChartRef.current.remove();
      subChartRef.current = null;
      subLine1Ref.current = null;
      subLine2Ref.current = null;
      subHistRef.current  = null;
      setSubReady(false);
    }
  }, [subInd]);

  /* ── Re-apply theme colours ─────────────────────────────────────────── */
  useEffect(() => {
    const c = getChartColors(theme);
    for (const ch of [chartRef.current, subChartRef.current]) {
      if (!ch) continue;
      ch.applyOptions({
        layout: { background: { type: ColorType.Solid, color: c.bg }, textColor: c.text },
        grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
        timeScale: { borderColor: c.border },
        rightPriceScale: { borderColor: c.border },
        crosshair: {
          vertLine: { color: '#4ade80', labelBackgroundColor: c.cross },
          horzLine: { color: '#4ade80', labelBackgroundColor: c.cross },
        },
      });
    }
  }, [theme]);

  /* ── Rebuild price series when chartType changes ────────────────────── */
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !chartReady || !candles.length) return;
    if (priceSeriesRef.current) { try { chart.removeSeries(priceSeriesRef.current); } catch (_) {} priceSeriesRef.current = null; }

    let series: any;
    const pf = priceFormat(candles[candles.length - 1].close);

    if (chartType === 'candle' || chartType === 'heikinashi') {
      series = chart.addSeries(CandlestickSeries, { upColor: '#0ecb81', downColor: '#f6465d', borderVisible: false, wickUpColor: '#0ecb81', wickDownColor: '#f6465d' });
    } else if (chartType === 'bar') {
      series = chart.addSeries(BarSeries, { upColor: '#0ecb81', downColor: '#f6465d' });
    } else if (chartType === 'line') {
      series = chart.addSeries(LineSeries, { color: '#4ade80', lineWidth: 2 });
    } else if (chartType === 'area') {
      series = chart.addSeries(AreaSeries, { lineColor: '#4ade80', topColor: '#4ade8040', bottomColor: '#4ade8004', lineWidth: 2 });
    } else {
      series = chart.addSeries(AreaSeries, { lineColor: '#4ade80', topColor: '#4ade8030', bottomColor: '#4ade8005', lineWidth: 2 });
    }
    series.applyOptions({ priceFormat: pf });
    priceSeriesRef.current = series;
    updatePriceSeries();
  }, [chartReady, chartType]);

  /* ── Helper: push data to price series ─────────────────────────────── */
  const updatePriceSeries = useCallback(() => {
    const series = priceSeriesRef.current;
    if (!series || !displayCandles.length) return;
    const pf = priceFormat(displayCandles[displayCandles.length - 1].close);
    series.applyOptions({ priceFormat: pf });
    if (chartType === 'candle' || chartType === 'heikinashi' || chartType === 'bar') {
      series.setData(displayCandles.map(c => ({ time: Number(c.time) as any, open: c.open, high: c.high, low: c.low, close: c.close })));
    } else {
      series.setData(displayCandles.map(c => ({ time: Number(c.time) as any, value: c.close })));
    }
    /* After a zoom-triggered fetch restore the user's visible range instead of fitContent */
    if (autoIntervalRef.current && isNumericVisibleRange(zoomRangeRef.current)) {
      const { from, to } = zoomRangeRef.current;
      const firstTime = Number(displayCandles[0]?.time);
      const lastTime = Number(displayCandles[displayCandles.length - 1]?.time);
      const safeFrom = Math.max(from, firstTime);
      const safeTo = Math.min(to, lastTime);
      if (Number.isFinite(safeFrom) && Number.isFinite(safeTo) && safeFrom < safeTo) {
        try { chartRef.current?.timeScale().setVisibleRange({ from: safeFrom as any, to: safeTo as any }); } catch (_) {}
      }
      autoIntervalRef.current = false;
      zoomRangeRef.current = null;
    } else if (externalCandlesReady && (
      fitAfterIntervalDataRef.current ||
      lastFitKeyRef.current !== `${symbol}:${interval}:${range}:${chartType}`
    )) {
      fitAfterIntervalDataRef.current = false;
      fitPendingRef.current = true;
      lastFitKeyRef.current = `${symbol}:${interval}:${range}:${chartType}`;
      // Wait for both the series update and auto-sized chart layout. The
      // selected timeframe may have been cached, but the chart still needs its
      // local candle state to catch up before fitting the new range.
      requestAnimationFrame(() => requestAnimationFrame(applyPendingChartFit));
    }
  }, [displayCandles, chartType, externalCandlesReady, applyPendingChartFit, interval, range, symbol]);

  /* ── Push candle data whenever candles change ───────────────────────── */
  useEffect(() => {
    if (!chartReady || !candles.length) return;
    updatePriceSeries();

    /* Volume */
    if (volSeriesRef.current && showVol) {
      volSeriesRef.current.setData(displayCandles.map(c => ({
        time: Number(c.time) as any,
        value: (c as any).volume ?? 0,
        color: c.close >= c.open ? '#0ecb8125' : '#f6465d25',
      })));
    }
    if (volSeriesRef.current && !showVol) { volSeriesRef.current.setData([]); }
  }, [displayCandles, chartReady, showVol, updatePriceSeries]);

  /* ── Overlay indicators ─────────────────────────────────────────────── */
  const overlayRefs: Record<string, React.MutableRefObject<any>> = {
    ma7: ma7Ref, ma25: ma25Ref, ma99: ma99Ref,
    ema12: ema12Ref, ema26: ema26Ref, ema50: ema50Ref, ema200: ema200Ref,
    vwap: vwapRef,
  };

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !chartReady || !candles.length || !Object.keys(indicatorData).length) return;

    /* Remove all overlay series first */
    for (const ref of Object.values(overlayRefs)) {
      if (ref.current) { try { chart.removeSeries(ref.current); } catch (_) {} ref.current = null; }
    }
    for (const ref of [bbUpperRef, bbMidRef, bbLowerRef]) {
      if (ref.current) { try { chart.removeSeries(ref.current); } catch (_) {} ref.current = null; }
    }

    const timestamps = candles.map(c => Number(c.time) as any);

    /* Add active overlays */
    const addLine = (ref: React.MutableRefObject<any>, color: string, data: (number|null)[], dash = false) => {
      const s = chart.addSeries(LineSeries, { color, lineWidth: 1, lineStyle: dash ? 2 : 0, crosshairMarkerVisible: false, lastValueVisible: false, priceLineVisible: false });
      s.setData(data.flatMap((v, i) =>
        v != null && Number.isFinite(v) ? [{ time: timestamps[i], value: v }] : [],
      ));
      ref.current = s;
    };

    for (const ind of OVERLAY_INDICATORS) {
      if (!activeOverlays.has(ind.id)) continue;
      if (ind.type === 'sma' || ind.type === 'ema') {
        const key = ind.id as keyof typeof indicatorData;
        const d = indicatorData[key] as (number|null)[];
        if (d) addLine(overlayRefs[ind.id], ind.color, d);
      } else if (ind.id === 'vwap' && indicatorData.vwap) {
        addLine(vwapRef, ind.color, indicatorData.vwap as (number|null)[]);
      } else if (ind.id === 'bb' && indicatorData.bb) {
        const bb = indicatorData.bb as ReturnType<typeof calcBB>;
        addLine(bbUpperRef, '#94a3b880', bb.upper, true);
        addLine(bbMidRef,   '#94a3b8',   bb.middle, false);
        addLine(bbLowerRef, '#94a3b880', bb.lower, true);
      }
    }
  }, [candles, chartReady, activeOverlays, indicatorData]);

  /* ── Sub indicator data ─────────────────────────────────────────────── */
  useEffect(() => {
    const chart = subChartRef.current;
    if (!chart || !subReady || subInd === 'none' || !candles.length) return;

    for (const ref of [subLine1Ref, subLine2Ref, subHistRef]) {
      if (ref.current) { try { chart.removeSeries(ref.current); } catch (_) {} ref.current = null; }
    }

    const timestamps = candles.map(c => Number(c.time) as any);
    const addSub = (ref: React.MutableRefObject<any>, color: string, data: (number|null)[], width = 1) => {
      const s = chart.addSeries(LineSeries, { color, lineWidth: width as any, crosshairMarkerVisible: false, lastValueVisible: true, priceLineVisible: false });
      s.setData(data.flatMap((v, i) =>
        v != null && Number.isFinite(v) ? [{ time: timestamps[i], value: v }] : [],
      ));
      ref.current = s;
      return s;
    };
    const addHist = (ref: React.MutableRefObject<any>, data: (number|null)[]) => {
      const s = chart.addSeries(HistogramSeries, { priceFormat: { type: 'price', precision: 6, minMove: 0.000001 }, lastValueVisible: true, priceLineVisible: false });
      s.setData(data.flatMap((v, i) =>
        v != null && Number.isFinite(v)
          ? [{ time: timestamps[i], value: v, color: v >= 0 ? '#0ecb8160' : '#f6465d60' }]
          : [],
      ));
      ref.current = s;
    };

    if (subInd === 'rsi' && indicatorData.rsi) {
      addSub(subLine1Ref, '#f59e0b', indicatorData.rsi as (number|null)[], 1);
      /* overbought/oversold price lines */
      if (subLine1Ref.current) {
        subLine1Ref.current.createPriceLine({ price: 70, color: '#ef444450', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'OB' });
        subLine1Ref.current.createPriceLine({ price: 30, color: '#0ecb8150', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'OS' });
        subLine1Ref.current.createPriceLine({ price: 50, color: '#94a3b830', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
      }
    } else if (subInd === 'macd' && indicatorData.macd) {
      const { macd: m, signal: sig, hist } = indicatorData.macd as ReturnType<typeof calcMacd>;
      addHist(subHistRef, hist);
      addSub(subLine1Ref, '#3b82f6', m, 1);
      addSub(subLine2Ref, '#f59e0b', sig, 1);
    } else if (subInd === 'stoch' && indicatorData.stoch) {
      const { k, d } = indicatorData.stoch as ReturnType<typeof calcStoch>;
      addSub(subLine1Ref, '#3b82f6', k, 1);
      addSub(subLine2Ref, '#f59e0b', d, 1);
      if (subLine1Ref.current) {
        subLine1Ref.current.createPriceLine({ price: 80, color: '#ef444450', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '80' });
        subLine1Ref.current.createPriceLine({ price: 20, color: '#0ecb8150', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '20' });
      }
    } else if (subInd === 'cci' && indicatorData.cci) {
      addSub(subLine1Ref, '#a78bfa', indicatorData.cci as (number|null)[], 1);
      if (subLine1Ref.current) {
        subLine1Ref.current.createPriceLine({ price: 100,  color: '#ef444450', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '+100' });
        subLine1Ref.current.createPriceLine({ price: -100, color: '#0ecb8150', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '-100' });
        subLine1Ref.current.createPriceLine({ price: 0,    color: '#94a3b830', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
      }
    } else if (subInd === 'williams' && indicatorData.williams) {
      addSub(subLine1Ref, '#34d399', indicatorData.williams as (number|null)[], 1);
      if (subLine1Ref.current) {
        subLine1Ref.current.createPriceLine({ price: -20, color: '#ef444450', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '-20' });
        subLine1Ref.current.createPriceLine({ price: -80, color: '#0ecb8150', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '-80' });
      }
    }

    /* Sync initial time range */
    syncTimeScaleRange(chartRef.current, chart);
  }, [subReady, subInd, candles, indicatorData, syncTimeScaleRange]);

  /* ── Subscribe to visible time range changes → auto-switch interval ─── */
  useEffect(() => {
    const chart = chartRef.current;
    // Mobile owns its candle interval and data. A second zoom-driven request
    // here can arrive late and overwrite the selected pair/timeframe.
    if (!chart || !chartReady || externalDataOnly || disableAutoInterval) return;

    const handler = (range: any) => {
      if (!isNumericVisibleRange(range)) return;
      const { from, to } = range;
      const span = to - from;
      if (span <= 0 || !isFinite(span)) return;

      if (zoomTimerRef2.current) clearTimeout(zoomTimerRef2.current);
      zoomTimerRef2.current = setTimeout(() => {
        const best  = bestIntervalForSpan(span);
        const curIv = effectiveIntervalRef.current;
        /* Don't auto-switch for long-range presets (1Y/2Y/5Y etc.) */
        if (RANGE_PRESET_MAP[curIv] || best === curIv) return;
        fetchForZoom(best, { from, to });
      }, 900);
    };

    chart.timeScale().subscribeVisibleTimeRangeChange(handler);
    return () => {
      chart.timeScale().unsubscribeVisibleTimeRangeChange(handler);
      if (zoomTimerRef2.current) clearTimeout(zoomTimerRef2.current);
    };
  }, [chartReady, fetchForZoom, externalDataOnly, disableAutoInterval]);

  /* ── Zoom helpers ───────────────────────────────────────────────────── */
  const fitContent = () => {
    fitChartToData(chartRef.current, priceSeriesRef.current);
    fitChartToData(
      subChartRef.current,
      subLine1Ref.current ?? subLine2Ref.current ?? subHistRef.current,
    );
  };
  const changeZoom = (factor: number) => {
    const timeScale = chartRef.current?.timeScale();
    const candleCount = priceSeriesRef.current?.data?.().length ?? 0;
    if (!timeScale || candleCount < 2) return;

    try {
      const range = timeScale.getVisibleLogicalRange();
      if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to) || range.from >= range.to) {
        fitContent();
        return;
      }

      const maxSpan = candleCount - 1;
      const minSpan = Math.min(5, maxSpan);
      const currentSpan = range.to - range.from;
      const nextSpan = Math.max(minSpan, Math.min(maxSpan, currentSpan * factor));
      const center = (range.from + range.to) / 2;
      let from = center - nextSpan / 2;
      let to = center + nextSpan / 2;

      if (from < 0) {
        to = Math.min(maxSpan, to - from);
        from = 0;
      }
      if (to > maxSpan) {
        from = Math.max(0, from - (to - maxSpan));
        to = maxSpan;
      }
      if (Number.isFinite(from) && Number.isFinite(to) && from < to) {
        timeScale.setVisibleLogicalRange({ from, to });
      }
    } catch {
      fitContent();
    }
  };
  const zoomIn = () => changeZoom(0.7);
  const zoomOut = () => changeZoom(1.4);
  const resizePriceRange = (range: { from: number; to: number }, factor: number) => {
    if (useLogPriceScale && range.from > 0) {
      const logFrom = Math.log(range.from);
      const logTo = Math.log(range.to);
      const midpoint = (logFrom + logTo) / 2;
      const halfSpan = ((logTo - logFrom) * factor) / 2;
      return { from: Math.exp(midpoint - halfSpan), to: Math.exp(midpoint + halfSpan) };
    }
    const midpoint = (range.from + range.to) / 2;
    const halfSpan = ((range.to - range.from) * factor) / 2;
    return { from: Math.max(0, midpoint - halfSpan), to: midpoint + halfSpan };
  };
  const priceScaleZoom = (factor: number) => {
    const scale = chartRef.current?.priceScale('right');
    const visibleRange = scale?.getVisibleRange();
    if (!scale || !visibleRange || !Number.isFinite(visibleRange.from) || !Number.isFinite(visibleRange.to)) return;

    const nextRange = resizePriceRange(visibleRange, factor);
    if (Number.isFinite(nextRange.from) && Number.isFinite(nextRange.to) && nextRange.from < nextRange.to) {
      try { scale.setVisibleRange(nextRange); } catch { /* The chart may be updating its data. */ }
    }
  };
  const resetPriceScale = () => {
    try { chartRef.current?.priceScale('right').setAutoScale(true); } catch { /* The chart may be unmounted. */ }
  };
  const startPriceScaleGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const chart = chartRef.current;
    const scale = chart?.priceScale('right');
    const rect = mainRef.current?.getBoundingClientRect();
    if (!chart || !scale || !rect || rect.height <= 0) return;

    let range = scale.getVisibleRange();
    if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to) || range.from >= range.to) {
      const rows = priceSeriesRef.current?.data?.() as Array<{ low?: number; high?: number; value?: number }> | undefined;
      let min = Infinity;
      let max = -Infinity;
      for (const row of rows ?? []) {
        const low = Number(row.low ?? row.value);
        const high = Number(row.high ?? row.value);
        if (Number.isFinite(low)) min = Math.min(min, low);
        if (Number.isFinite(high)) max = Math.max(max, high);
      }
      if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) return;
      const padding = Math.max((max - min) * 0.1, Math.abs(max) * 0.001);
      range = {
        from: useLogPriceScale ? Math.max(Number.MIN_VALUE, min - padding) : Math.max(0, min - padding),
        to: max + padding,
      };
    }

    event.preventDefault();
    event.stopPropagation();
    priceScaleGestureRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startX: event.clientX,
      height: rect.height,
      range: { from: range.from, to: range.to },
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Pointer capture is optional. */ }
  };
  const movePriceScaleGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = priceScaleGestureRef.current;
    const scale = chartRef.current?.priceScale('right');
    if (!gesture || gesture.pointerId !== event.pointerId || !scale) return;
    event.preventDefault();
    event.stopPropagation();

    const direction = (event.clientY - gesture.startY) / Math.max(gesture.height, 1);
    const factor = Math.max(0.08, Math.min(12, Math.exp(direction * 3)));
    const nextRange = resizePriceRange(gesture.range, factor);
    if (Number.isFinite(nextRange.from) && Number.isFinite(nextRange.to) && nextRange.from < nextRange.to) {
      try { scale.setVisibleRange(nextRange); } catch { /* Ignore transient chart updates. */ }
    }
  };
  const endPriceScaleGesture = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = priceScaleGestureRef.current;
    if (gesture?.pointerId !== event.pointerId) return;
    priceScaleGestureRef.current = null;
    const moved = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > 10;
    if (event.pointerType === "touch") {
      if (moved) {
        priceAxisTapRef.current = null;
      } else {
        const now = performance.now();
        const previousTap = priceAxisTapRef.current;
        if (previousTap && now - previousTap.at <= 350 && Math.hypot(event.clientX - previousTap.x, event.clientY - previousTap.y) <= 28) {
          priceAxisTapRef.current = null;
          resetPriceScale();
        } else {
          priceAxisTapRef.current = { at: now, x: event.clientX, y: event.clientY };
        }
      }
    }
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch { /* The browser may already have released the pointer. */ }
  };
  const priceAxisWidth = Math.max(72, chartReady ? (chartRef.current?.priceScale('right').width() ?? 72) : 72);

  /* ── Screenshot ─────────────────────────────────────────────────────── */
  const screenshot = () => {
    const canvas = mainRef.current?.querySelector('canvas');
    if (!canvas) return;
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `${symbol.replace('/','-')}-${interval}-${Date.now()}.png`;
    a.click();
  };

  /* ── Derived display values ─────────────────────────────────────────── */
  const lastP    = livePrice || candles[candles.length - 1]?.close || 0;
  const changePercent = Number.isFinite(liveChangePercentProp)
    ? Number(liveChangePercentProp)
    : ticker?.change ?? 0;
  const isUp     = changePercent >= 0;
  const decimals = lastP < 0.000001 ? 12 : lastP < 0.0001 ? 10 : lastP < 0.01 ? 8 : lastP < 1 ? 6 : lastP < 100 ? 4 : 2;
  const col      = getChartColors(theme);
  const isLight  = col.bg === '#ffffff';
  const isCandleChart = chartType === 'candle';
  const borderC  = `1px solid ${col.grid}`;
  const selectedDrawing = drawings.find(drawing => drawing.id === selectedDrawingId) ?? null;

  useEffect(() => {
    if (isCandleChart) return;
    setActiveDrawingTool("select");
    setSelectedDrawingId(null);
    setShowDrawingTools(false);
  }, [isCandleChart]);

  const selectDrawing = useCallback((id: string | null) => {
    setSelectedDrawingId(id);
  }, []);

  const createDrawing = useCallback((drawing: ChartDrawing) => {
    if (!drawingsReady) return;
    commitDrawings([...drawings, drawing]);
    setSelectedDrawingId(drawing.id);
  }, [commitDrawings, drawings, drawingsReady]);

  const editDrawing = useCallback((id: string, drawing: ChartDrawing) => {
    updateDrawing(id, drawing);
  }, [updateDrawing]);

  const updateSelectedDrawing = useCallback((patch: Partial<ChartDrawing>) => {
    if (selectedDrawing) updateDrawing(selectedDrawing.id, patch);
  }, [selectedDrawing, updateDrawing]);

  const changeDrawingStyle = useCallback((patch: Partial<Pick<ChartDrawing, "color" | "width" | "dashed">>) => {
    if (selectedDrawing) updateDrawing(selectedDrawing.id, patch);
    else setDrawingStyle(previous => ({ ...previous, ...patch }));
  }, [selectedDrawing, updateDrawing]);

  const subLabel: Record<SubIndicator, string> = {
    none: '', rsi: 'RSI (14)', macd: 'MACD (12, 26, 9)', stoch: 'Stochastic (14, 3, 3)', cci: 'CCI (20)', williams: 'Williams %R (14)',
  };

  const toggleOverlay = (id: string) => setActiveOverlays(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  const toggleFullscreen = () => setFullscreen((expanded) => !expanded);

  const chartMarkup = (
    <div
      ref={wrapRef}
      className="relative flex h-full w-full min-h-0 min-w-0 flex-col"
      style={{
        backgroundColor: col.bg,
        color: col.text,
      }}
    >
      {/* ── TOP STATS BAR ── */}
      <div data-testid="chart-market-summary"
        data-price-source={executionOnly ? "orahdex-confirmed-fills" : "online-reference"}
        data-last-candle-close={chartCandles[chartCandles.length - 1]?.close ?? ""}
        data-candle-count={chartCandles.length}
        className="flex items-center gap-2 px-3 py-1.5 border-b shrink-0 overflow-x-auto scrollbar-hide" style={{ borderColor: col.grid }}>
        <span className="text-xs font-black text-green-400 shrink-0">{symbol.replace(/-PERP/i, '')}</span>
        {lastP > 0 && (
          <>
            <span className="text-sm font-bold font-mono shrink-0" style={{ color: isUp ? '#0ecb81' : '#f6465d' }}>
              {pPrefix}{lastP.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}{pSuffix}
            </span>
            <span className={`text-xs font-bold px-1.5 py-0.5 rounded shrink-0 ${isUp ? 'text-green-400 bg-green-400/10' : 'text-red-400 bg-red-400/10'}`}>
              {isUp ? '+' : ''}{changePercent.toFixed(2)}%
            </span>
            {ticker && (
              <>
                <span className="text-[10px] shrink-0" style={{ color: col.text }}>H: <span style={{ color: '#0ecb81' }}>{pPrefix}{fmtPrice(ticker.high, lastP)}</span></span>
                <span className="text-[10px] shrink-0" style={{ color: col.text }}>L: <span style={{ color: '#f6465d' }}>{pPrefix}{fmtPrice(ticker.low, lastP)}</span></span>
                <span className="text-[10px] shrink-0" style={{ color: col.text }}>Vol: <span className="font-mono">{ticker.vol > 1e6 ? `${(ticker.vol/1e6).toFixed(2)}M` : ticker.vol > 1e3 ? `${(ticker.vol/1e3).toFixed(2)}K` : ticker.vol.toFixed(2)}</span></span>
              </>
            )}
          </>
        )}
        <div className="ml-auto flex items-center gap-1 shrink-0">
          <span
            className={`text-[10px] font-mono ${dataSourceLabel ? 'text-amber-300/80' : 'text-green-400/70'}`}
            title={dataSourceTitle ?? (executionOnly
              ? "Confirmed OrahDEX fills only. Open orders and online quotes do not change these candles."
              : ticker?.confirmed && candlePriceSource.includes("online-reference:")
                ? "Candles show real online-reference history. The displayed orderbook price remains the latest confirmed OrahDEX fill."
                : "Online reference prices. Any confirmed OrahDEX fills are retained in their historical candle ranges.")}
            data-testid="text-chart-data-source"
          >
            {dataSourceLabel ?? (executionOnly ? "OrahDEX confirmed fills"
              : ticker?.confirmed && candlePriceSource.includes("online-reference:")
                ? "Reference candles"
                : candlePriceSource.includes("orahdex-trades") || candlePriceSource.includes("orahdex-confirmed-fills")
                  ? "Reference + fills" : "Online reference")}
          </span>
          {useLogPriceScale && (
            <span
              className="rounded border border-amber-400/25 bg-amber-400/10 px-1 py-0.5 text-[8px] font-bold tracking-wide text-amber-300/80"
              title="Logarithmic price scale keeps wide historical price moves readable"
              data-testid="chart-scale-mode"
            >
              LOG
            </span>
          )}
          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dataSourceLabel ? 'bg-amber-300' : 'bg-green-400 animate-pulse'}`} />
        </div>
      </div>

      {onRangeChange && (
        <div className="glass-control-rail shrink-0 border-b" style={{ borderColor: col.grid }}>
          {candleControls ?? (!hideIntervalBar && <ChartTimeControls kind="candles" value={interval}
            onChange={value => onIntervalChange?.(value)} />)}
          <ChartTimeControls kind="range" value={range} onChange={value => {
            if (value === range) {
              fitPendingRef.current = true;
              requestAnimationFrame(applyPendingChartFit);
            } else onRangeChange(value as ChartRange);
          }} />
        </div>
      )}
      {/* ── TOOLBAR ── */}
      <div className="glass-control-rail flex items-center gap-0.5 px-1.5 py-1 border-b shrink-0 overflow-x-auto scrollbar-hide" style={{ borderColor: col.grid }}>

        {/* Intervals — hidden when parent provides its own interval UI */}
        {!hideIntervalBar && !onRangeChange && (
          <>
            <div className="flex items-center gap-0.5 min-w-0 flex-1 overflow-x-auto scrollbar-hide">
              {INTERVALS.map(iv => (
                <button key={iv.id}
                  onClick={() => { setAutoInterval(null); onIntervalChange?.(iv.id); }}
                  className={`shrink-0 px-2 py-0.5 rounded text-[11px] font-semibold transition-all ${
                    (autoInterval ? autoInterval === iv.id : interval === iv.id)
                      ? autoInterval
                        ? 'bg-blue-500/20 text-blue-400 border border-blue-500/40'
                        : 'bg-green-500/20 text-green-400 border border-green-500/40'
                      : isLight ? 'text-gray-500 hover:bg-gray-100 hover:text-gray-800' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'
                  }`}
                  title={autoInterval && autoInterval === iv.id ? 'Auto-selected for current zoom' : undefined}
                >{iv.label}</button>
              ))}
            </div>
            {/* Auto-resolution badge */}
            {autoInterval && (
              <button
                onClick={() => { setAutoInterval(null); onIntervalChange?.(interval); }}
                className="shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-blue-500/20 text-blue-400 border border-blue-500/30 hover:bg-blue-500/30 transition-all"
                title="Auto-selected interval based on zoom level — click to reset"
              >
                Auto
              </button>
            )}
            <div className="w-px h-5 mx-1 shrink-0" style={{ background: col.grid }} />
          </>
        )}

        {hideIntervalBar && (
          <button
            onClick={fitContent}
            title="Reset selected view"
            aria-label="Reset selected view"
            className={`shrink-0 p-1 rounded ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}
          >
            <AlignCenter className="w-3.5 h-3.5" />
          </button>
        )}

        <div className="w-px h-5 mx-1 shrink-0" style={{ background: col.grid }} />

        {/* Chart types */}
        {CHART_TYPES.map(ct => (
          <button key={ct.id} title={ct.label} onClick={() => setChartType(ct.id)}
            className={`shrink-0 p-1 rounded transition-all ${chartType === ct.id ? 'text-green-400 bg-green-500/15' : isLight ? 'text-gray-400 hover:text-gray-700 hover:bg-gray-100' : 'text-muted-foreground hover:text-foreground hover:bg-white/8'}`}
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d={ct.svg} fill={ct.id === 'area' ? 'currentColor' : 'none'} fillOpacity={ct.id === 'area' ? 0.15 : 0} />
            </svg>
          </button>
        ))}

        {/* Drawing suite entry point and history */}
        <div className="w-px h-5 mx-1 shrink-0" style={{ background: col.grid }} />
        <button
          onClick={() => setShowDrawingTools(value => !value)}
          disabled={!isCandleChart || !chartReady || !drawingsReady || !candles.length}
          title={!isCandleChart ? "Switch to Candlesticks to draw" : showDrawingTools ? "Hide drawing tools" : "Show drawing tools"}
          aria-label={!isCandleChart ? "Switch to Candlesticks to draw" : showDrawingTools ? "Hide drawing tools" : "Show drawing tools"}
          aria-pressed={showDrawingTools}
          data-testid="button-chart-drawing-tools"
          className={`shrink-0 flex items-center gap-1 p-1 rounded transition-all disabled:opacity-40 ${
            showDrawingTools
              ? "text-amber-400 bg-amber-500/15"
              : isLight ? "text-gray-400 hover:bg-gray-100 hover:text-gray-700" : "text-muted-foreground hover:bg-white/5 hover:text-foreground"
          }`}
        >
          <Pencil className="w-3.5 h-3.5" />
          {drawings.length > 0 && <span className="text-[9px] font-bold">{drawings.length}</span>}
        </button>
        {(canUndo || canRedo || drawings.length > 0) && (
          <>
            <button
              onClick={undoDrawing}
              disabled={!canUndo}
              title="Undo drawing change"
              aria-label="Undo drawing change"
              data-testid="button-chart-undo-drawing"
              className={`shrink-0 p-1 rounded disabled:opacity-35 ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={redoDrawing}
              disabled={!canRedo}
              title="Redo drawing change"
              aria-label="Redo drawing change"
              data-testid="button-chart-redo-drawing"
              className={`shrink-0 p-1 rounded disabled:opacity-35 ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
            {drawings.length > 0 && (
              <button
                onClick={clearDrawings}
                title="Clear all drawings"
                aria-label="Clear all chart drawings"
                data-testid="button-chart-clear-drawings"
                className={`shrink-0 p-1 rounded ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </>
        )}

        <div className="w-px h-5 mx-1 shrink-0" style={{ background: col.grid }} />

        {/* Sub indicator selector */}
        <div className="flex items-center gap-0.5 shrink-0">
          {SUB_INDICATORS.filter(s => s.id !== 'none').map(s => (
            <button key={s.id} onClick={() => setSubInd(prev => prev === s.id ? 'none' : s.id)}
              className={`shrink-0 px-2 py-0.5 rounded text-[10px] font-bold transition-all ${
                subInd === s.id
                  ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40'
                  : isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'
              }`}
            >{s.label}</button>
          ))}
        </div>

        <div className="w-px h-5 mx-1 shrink-0" style={{ background: col.grid }} />

        {/* Overlay indicator panel toggle */}
        <button onClick={() => setShowIndicatorPanel(p => !p)} title="Indicators"
          className={`shrink-0 flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold transition-all ${
            showIndicatorPanel || activeOverlays.size > 0
              ? 'text-green-400 bg-green-500/15 border border-green-500/30'
              : isLight ? 'text-gray-500 hover:bg-gray-100' : 'text-muted-foreground hover:bg-white/5'
          }`}
        >
          <TrendingUp className="w-3 h-3" />
          {activeOverlays.size > 0 && <span className="text-green-400">{activeOverlays.size}</span>}
          {showIndicatorPanel ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>

        {/* Volume toggle */}
        <button onClick={() => setShowVol(p => !p)} title="Toggle Volume"
          className={`shrink-0 p-1 rounded transition-all ${showVol ? 'text-green-400 bg-green-500/15' : isLight ? 'text-gray-400 hover:bg-gray-100' : 'text-muted-foreground hover:bg-white/5'}`}
        >
          <BarChart2 className="w-3.5 h-3.5" />
        </button>

        <div className="w-px h-5 mx-1 shrink-0" style={{ background: col.grid }} />

        {/* Zoom controls */}
        <button onClick={zoomIn} title="Zoom in" aria-label="Zoom in" className={`shrink-0 p-1 rounded ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}><ZoomIn className="w-3.5 h-3.5" /></button>
        <button onClick={zoomOut} title="Zoom out" aria-label="Zoom out" className={`shrink-0 p-1 rounded ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}><ZoomOut className="w-3.5 h-3.5" /></button>
        {!hideIntervalBar && (
          <button onClick={fitContent} title="Reset selected view" aria-label="Reset selected view" className={`shrink-0 p-1 rounded ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}><AlignCenter className="w-3.5 h-3.5" /></button>
        )}

        <div className="w-px h-5 mx-1 shrink-0" style={{ background: col.grid }} />

        {/* Screenshot */}
        <button onClick={screenshot} title="Save chart image" className={`shrink-0 p-1 rounded ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}><Camera className="w-3.5 h-3.5" /></button>

        {/* Fullscreen */}
        <div
          className="sticky right-0 z-20 ml-auto shrink-0 pl-1"
          style={{ backgroundColor: col.bg, borderLeft: `1px solid ${col.grid}` }}
        >
          <button
            onClick={toggleFullscreen}
            title={fullscreen ? "Exit fullscreen" : "Expand chart fullscreen"}
            aria-label={fullscreen ? "Exit fullscreen chart" : "Expand chart fullscreen"}
            data-testid="button-chart-fullscreen"
            className={`shrink-0 p-1 rounded ${isLight ? 'text-gray-400 hover:bg-gray-100 hover:text-gray-700' : 'text-muted-foreground hover:bg-white/5 hover:text-foreground'}`}
          >
            {fullscreen ? <X className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* ── INDICATOR PANEL ── */}
      {showIndicatorPanel && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 border-b shrink-0" style={{ borderColor: col.grid, background: `${col.grid}40` }}>
          {OVERLAY_INDICATORS.map(ind => {
            const on = activeOverlays.has(ind.id);
            return (
              <button key={ind.id} onClick={() => toggleOverlay(ind.id)}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all border ${
                  on ? 'border-opacity-60' : 'border-opacity-20 opacity-50'
                }`}
                style={{
                  borderColor: ind.color,
                  background: on ? `${ind.color}18` : 'transparent',
                  color: on ? ind.color : col.text,
                }}
              >
                <span className="w-2.5 h-0.5 rounded-full inline-block shrink-0" style={{ background: ind.color }} />
                {ind.label}
              </button>
            );
          })}
          <div className="ml-auto text-[10px]" style={{ color: col.text, opacity: 0.5 }}>Click to toggle overlays</div>
        </div>
      )}

      {showDrawingTools && isCandleChart && (
        <div className="shrink-0 border-b" style={{ borderColor: col.grid, background: `${col.grid}30` }}>
          <div className="flex items-center gap-1 px-2 py-1.5 overflow-x-auto scrollbar-hide" role="toolbar" aria-label="Candlestick drawing tools">
            {CHART_DRAWING_TOOLS.map(tool => (
              <button
                key={tool.id}
                onClick={() => setActiveDrawingTool(tool.id)}
                title={tool.title}
                aria-label={tool.title}
                aria-pressed={activeDrawingTool === tool.id}
                data-testid={`button-chart-drawing-tool-${tool.id}`}
                className={`shrink-0 rounded px-2 py-1 text-[10px] font-semibold transition-colors ${
                  activeDrawingTool === tool.id
                    ? "border border-amber-400/40 bg-amber-400/15 text-amber-300"
                    : isLight ? "text-gray-500 hover:bg-gray-100 hover:text-gray-800" : "text-muted-foreground hover:bg-white/5 hover:text-foreground"
                }`}
              >
                {tool.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1.5 px-2 pb-1.5 overflow-x-auto scrollbar-hide" role="group" aria-label="Selected drawing style">
            <span className="shrink-0 text-[9px] opacity-60">{selectedDrawing ? "Style" : "Default"}</span>
            {CHART_DRAWING_COLORS.map(color => (
              <button
                key={color}
                onClick={() => changeDrawingStyle({ color })}
                title={`Set drawing color ${color}`}
                aria-label={`Set drawing color ${color}`}
                aria-pressed={(selectedDrawing?.color ?? drawingStyle.color) === color}
                data-testid={`button-chart-drawing-color-${color.slice(1)}`}
                className={`h-4 w-4 shrink-0 rounded-full border ${(selectedDrawing?.color ?? drawingStyle.color) === color ? "ring-2 ring-white/80" : ""}`}
                style={{ backgroundColor: color, borderColor: `${color}90` }}
              />
            ))}
            <span className="ml-1 shrink-0 text-[9px] opacity-60">Width</span>
            {([1, 2, 3] as const).map(width => (
              <button
                key={width}
                onClick={() => changeDrawingStyle({ width })}
                title={`Set line width ${width}`}
                aria-label={`Set drawing width ${width}`}
                aria-pressed={(selectedDrawing?.width ?? drawingStyle.width) === width}
                data-testid={`button-chart-drawing-width-${width}`}
                className={`flex h-5 w-6 shrink-0 items-center justify-center rounded text-[9px] ${
                  (selectedDrawing?.width ?? drawingStyle.width) === width ? "bg-amber-400/15 text-amber-300" : isLight ? "text-gray-500" : "text-muted-foreground"
                }`}
              >
                <span className="rounded-full bg-current" style={{ width: 8 + width * 2, height: width }} />
              </button>
            ))}
            <button
              onClick={() => changeDrawingStyle({ dashed: !(selectedDrawing?.dashed ?? drawingStyle.dashed) })}
              title="Toggle dashed line"
              aria-label="Toggle dashed drawing style"
              aria-pressed={selectedDrawing?.dashed ?? drawingStyle.dashed}
              data-testid="button-chart-drawing-dashed"
              className={`shrink-0 rounded px-2 py-1 text-[9px] ${
                (selectedDrawing?.dashed ?? drawingStyle.dashed) ? "bg-amber-400/15 text-amber-300" : isLight ? "text-gray-500" : "text-muted-foreground"
              }`}
            >
              Dashed
            </button>
            {selectedDrawing && ["trendline", "ray", "channel", "fib-retracement", "fib-extension"].includes(selectedDrawing.type) && (
              <>
                <button
                  onClick={() => updateSelectedDrawing({ extendLeft: !selectedDrawing.extendLeft })}
                  title="Toggle left extension"
                  aria-label="Toggle drawing extension to the left"
                  aria-pressed={selectedDrawing.extendLeft}
                  data-testid="button-chart-drawing-extend-left"
                  className={`shrink-0 rounded px-2 py-1 text-[9px] ${selectedDrawing.extendLeft ? "bg-amber-400/15 text-amber-300" : isLight ? "text-gray-500" : "text-muted-foreground"}`}
                >
                  Extend left
                </button>
                <button
                  onClick={() => updateSelectedDrawing({ extendRight: !selectedDrawing.extendRight })}
                  title="Toggle right extension"
                  aria-label="Toggle drawing extension to the right"
                  aria-pressed={selectedDrawing.extendRight}
                  data-testid="button-chart-drawing-extend-right"
                  className={`shrink-0 rounded px-2 py-1 text-[9px] ${selectedDrawing.extendRight ? "bg-amber-400/15 text-amber-300" : isLight ? "text-gray-500" : "text-muted-foreground"}`}
                >
                  Extend right
                </button>
              </>
            )}
            {selectedDrawing?.type === "text" && (
              <button
                onClick={() => {
                  const text = window.prompt("Edit chart label", selectedDrawing.text ?? "");
                  if (text?.trim()) updateSelectedDrawing({ text: text.trim().slice(0, 120) });
                }}
                title="Edit selected label"
                aria-label="Edit selected chart label"
                data-testid="button-chart-drawing-edit-text"
                className={`shrink-0 rounded px-2 py-1 text-[9px] ${isLight ? "text-gray-500" : "text-muted-foreground"}`}
              >
                Edit text
              </button>
            )}
            {selectedDrawing && (
              <button
                onClick={() => {
                  deleteDrawing(selectedDrawing.id);
                  setSelectedDrawingId(null);
                }}
                title="Delete selected drawing"
                aria-label="Delete selected drawing"
                data-testid="button-chart-drawing-delete-selected"
                className="shrink-0 rounded px-2 py-1 text-[9px] text-red-400"
              >
                Delete
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── MAIN CHART ── */}
      <div className="flex-1 min-h-0 relative" style={{ minHeight: subInd !== 'none' ? 0 : undefined }}>
        {loading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center z-10 gap-3" style={{ backgroundColor: col.bg }}>
            <div className="flex gap-1">{[0,1,2].map(i => (<span key={i} className="w-2 h-2 rounded-full bg-green-400 animate-bounce" style={{ animationDelay: `${i*150}ms` }} />))}</div>
            <p className="text-xs" style={{ color: col.text }}>Loading {parts.base}/{parts.quote}…</p>
          </div>
        )}
        {!loading && candles.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center px-6 text-center pointer-events-none">
            {executionOnly ? (
              <div className="flex max-w-sm flex-col items-center gap-2">
                <p className="text-xs" style={{ color: col.text, opacity: 0.78 }}>
                  No confirmed fills are in this {range} view for {parts.base}/{parts.quote}.
                </p>
                {onRangeChange && range !== "All" && (
                  <button
                    type="button"
                    className="pointer-events-auto rounded-md border border-emerald-500/40 px-3 py-1.5 text-xs font-medium text-emerald-400 hover:bg-emerald-500/10"
                    onClick={() => onRangeChange(range === "1D" || range === "1W" ? "1M" : "All")}
                  >
                    Show {range === "1D" || range === "1W" ? "1M" : "all"} confirmed fills
                  </button>
                )}
              </div>
            ) : (
              <p className="text-xs" style={{ color: col.text, opacity: 0.72 }}>
                No candle history is available for {parts.base}/{parts.quote} yet.
              </p>
            )}
          </div>
        )}
        <div
          ref={mainRef}
          className="w-full h-full"
          tabIndex={0}
          style={{ cursor: activeDrawingTool === "select" ? undefined : "crosshair", outline: "none" }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setActiveDrawingTool("select");
              setSelectedDrawingId(null);
              return;
            }
            if ((event.key === "Delete" || event.key === "Backspace") && selectedDrawingId) {
              event.preventDefault();
              deleteDrawing(selectedDrawingId);
              setSelectedDrawingId(null);
              return;
            }
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
              event.preventDefault();
              if (event.shiftKey) redoDrawing();
              else undoDrawing();
            } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "y") {
              event.preventDefault();
              redoDrawing();
            }
          }}
          onPointerDown={(event) => {
            if (event.pointerType === 'touch') {
              touchScrubbingRef.current = true;
              lastTouchCandleRef.current = null;
              unlockCandleAudio();
            }
          }}
          onPointerUp={() => {
            touchScrubbingRef.current = false;
            lastTouchCandleRef.current = null;
          }}
          onPointerCancel={() => {
            touchScrubbingRef.current = false;
            lastTouchCandleRef.current = null;
          }}
          onPointerLeave={() => {
            touchScrubbingRef.current = false;
            lastTouchCandleRef.current = null;
          }}
        />
        <div
          className="absolute right-0 top-0 z-[9] select-none"
          style={{
            width: priceAxisWidth,
            height: "100%",
            touchAction: "none",
            cursor: "ns-resize",
          }}
          role="group"
          aria-label="Price scale. Drag up or down to zoom; double-tap on a phone or double-click on desktop to reset."
          tabIndex={0}
          data-testid="chart-price-scale-control"
          onPointerDown={startPriceScaleGesture}
          onPointerMove={movePriceScaleGesture}
          onPointerUp={endPriceScaleGesture}
          onPointerCancel={endPriceScaleGesture}
          onDoubleClick={(event) => {
            event.preventDefault();
            resetPriceScale();
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp" || event.key === "+") {
              event.preventDefault();
              priceScaleZoom(0.8);
            } else if (event.key === "ArrowDown" || event.key === "-") {
              event.preventDefault();
              priceScaleZoom(1.25);
            } else if (event.key === "Home") {
              event.preventDefault();
              resetPriceScale();
            }
          }}
        />
        <ChartDrawingSurface
          chartRef={chartRef}
          priceSeriesRef={priceSeriesRef}
          containerRef={mainRef}
          enabled={isCandleChart}
          ready={chartReady && drawingsReady}
          symbol={symbol}
          tool={activeDrawingTool}
          drawings={drawings}
          selectedId={selectedDrawingId}
          style={drawingStyle}
          onSelect={selectDrawing}
          onCreate={createDrawing}
          onEdit={editDrawing}
        />
        {activeDrawingTool !== "select" && (
          <div
            className="absolute top-2 right-2 z-10 max-w-[78%] rounded-md px-2 py-1 text-[10px] text-right pointer-events-none"
            style={{ color: col.text, background: `${col.bg}e8`, border: `1px solid ${col.grid}` }}
            data-testid="status-chart-drawing-mode"
            aria-live="polite"
          >
            {activeDrawingTool === "brush"
              ? "Drag on the chart to draw. Choose Select to finish."
              : activeDrawingTool === "text"
                ? "Tap the chart to place a label."
                : activeDrawingTool === "horizontal" || activeDrawingTool === "vertical"
                  ? "Tap the chart to place a level."
                  : `Tap the required points for ${CHART_DRAWING_TOOLS.find(item => item.id === activeDrawingTool)?.label ?? "drawing"}. Choose Select to finish.`}
          </div>
        )}
        {/* Watermark — top-left corner */}
        {!loading && (
          <div className="absolute top-3 left-3 pointer-events-none z-[5]">
            <span
              className="select-none font-black uppercase"
              style={{
                fontSize: '13px',
                fontFamily: "'Inter', sans-serif",
                color: theme === 'light' ? 'rgba(0,0,0,0.15)' : 'rgba(255,255,255,0.18)',
                letterSpacing: '0.15em',
              }}
            >
              OrahDEX
            </span>
          </div>
        )}
        {/* ── OHLCV HOVER INFO — absolute so it never shifts the chart layout ── */}
        {hoverInfo && (
          <div
            className="absolute top-0 left-0 right-0 z-20 flex items-center gap-3 px-3 py-1 text-[10px] font-mono pointer-events-none"
            style={{
              background: candleStepPulse ? 'rgba(74, 222, 128, 0.1)' : `${col.bg}e8`,
              borderBottom: `1px solid ${candleStepPulse ? '#4ade80' : col.grid}`,
              transition: 'background-color 80ms ease, border-color 80ms ease',
            }}
          >
            <span>O <span className="font-bold" style={{ color: hoverInfo.c >= hoverInfo.o ? '#0ecb81' : '#f6465d' }}>{pPrefix}{fmtPrice(hoverInfo.o, lastP)}</span></span>
            <span>H <span className="font-bold text-green-400">{pPrefix}{fmtPrice(hoverInfo.h, lastP)}</span></span>
            <span>L <span className="font-bold text-red-400">{pPrefix}{fmtPrice(hoverInfo.l, lastP)}</span></span>
            <span>C <span className="font-bold" style={{ color: hoverInfo.c >= hoverInfo.o ? '#0ecb81' : '#f6465d' }}>{pPrefix}{fmtPrice(hoverInfo.c, lastP)}</span></span>
            {hoverInfo.v > 0 && <span>V <span className="font-bold text-blue-400">{hoverInfo.v > 1e6 ? `${(hoverInfo.v/1e6).toFixed(3)}M` : hoverInfo.v > 1e3 ? `${(hoverInfo.v/1e3).toFixed(3)}K` : hoverInfo.v.toFixed(4)}</span></span>}
            {hoverInfo.c > hoverInfo.o
              ? <span className="text-green-400 font-bold">▲ {(((hoverInfo.c - hoverInfo.o) / hoverInfo.o) * 100).toFixed(2)}%</span>
              : <span className="text-red-400 font-bold">▼ {(((hoverInfo.o - hoverInfo.c) / hoverInfo.o) * 100).toFixed(2)}%</span>
            }
          </div>
        )}
      </div>

      {/* ── SUB INDICATOR CHART ── */}
      {subInd !== 'none' && (
        <div className="shrink-0 border-t" style={{ height: '130px', borderColor: col.grid }}>
          <div className="flex items-center gap-2 px-3 py-0.5 border-b" style={{ borderColor: col.grid, background: `${col.grid}30` }}>
            <span className="text-[10px] font-bold text-amber-400">{subLabel[subInd]}</span>
            {subInd === 'macd' && (
              <span className="text-[10px]" style={{ color: col.text, opacity: 0.5 }}>
                <span className="text-blue-400">— MACD</span> · <span className="text-amber-400">— Signal</span> · <span style={{ color: '#0ecb81' }}>▮ Hist</span>
              </span>
            )}
            {subInd === 'stoch' && (
              <span className="text-[10px]" style={{ color: col.text, opacity: 0.5 }}>
                <span className="text-blue-400">— %K</span> · <span className="text-amber-400">— %D</span>
              </span>
            )}
          </div>
          <div ref={subRef} className="w-full" style={{ height: '103px' }} />
        </div>
      )}
    </div>
  );

  return (
    <>
      <div
        ref={fullscreenSlotRef}
        className={fullscreen ? "hidden" : "h-full w-full min-h-0 min-w-0"}
        aria-hidden={fullscreen}
      />
      {fullscreenHost ? createPortal(chartMarkup, fullscreenHost) : null}
    </>
  );
}

export { OrahChart as Chart };
