import { useCallback, useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { LineSeries } from "lightweight-charts";
import type { IChartApi } from "lightweight-charts";

interface ChartPoint {
  time: number;
  price: number;
}

interface ChartDrawing {
  id: string;
  start: ChartPoint;
  end: ChartPoint;
  color: string;
}

interface StoredDrawings {
  symbol: string;
  drawings: ChartDrawing[];
}

interface UseChartDrawingsOptions {
  symbol: string;
  chartRef: MutableRefObject<IChartApi | null>;
  priceSeriesRef: MutableRefObject<any>;
  chartReady: boolean;
  enabled: boolean;
}

const DRAWING_LIMIT = 100;
const DRAWING_COLORS = ["#f59e0b", "#38bdf8", "#fb7185", "#a78bfa"];

function storageKey(symbol: string): string {
  return `orahdex-chart-drawings:v1:${encodeURIComponent(symbol)}`;
}

function readSavedDrawings(symbol: string): ChartDrawing[] {
  if (typeof window === "undefined") return [];
  try {
    const saved = JSON.parse(window.localStorage.getItem(storageKey(symbol)) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved
      .filter((line): line is ChartDrawing =>
        !!line &&
        typeof line.id === "string" &&
        typeof line.color === "string" &&
        !!line.start &&
        !!line.end &&
        Number.isFinite(line.start.time) &&
        Number.isFinite(line.start.price) &&
        Number.isFinite(line.end.time) &&
        Number.isFinite(line.end.price) &&
        line.start.time > 0 &&
        line.end.time > line.start.time &&
        line.start.price > 0 &&
        line.end.price > 0,
      )
      .slice(-DRAWING_LIMIT);
  } catch {
    return [];
  }
}

function createDrawingId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function useChartDrawings({
  symbol,
  chartRef,
  priceSeriesRef,
  chartReady,
  enabled,
}: UseChartDrawingsOptions) {
  const [stored, setStored] = useState<StoredDrawings>(() => ({
    symbol,
    drawings: readSavedDrawings(symbol),
  }));
  const [drawingMode, setDrawingMode] = useState(false);
  const [awaitingEndPoint, setAwaitingEndPoint] = useState(false);
  const modeRef = useRef(false);
  const pendingPointRef = useRef<ChartPoint | null>(null);
  const drawingSeriesRef = useRef<any[]>([]);
  const currentDrawings = stored.symbol === symbol ? stored.drawings : [];
  const currentDrawingsRef = useRef(currentDrawings);
  const drawingsReady = stored.symbol === symbol;

  modeRef.current = drawingMode && enabled;
  currentDrawingsRef.current = currentDrawings;

  useEffect(() => {
    if (enabled) return;
    pendingPointRef.current = null;
    setAwaitingEndPoint(false);
    setDrawingMode(false);
  }, [enabled]);

  useEffect(() => {
    setDrawingMode(false);
    setAwaitingEndPoint(false);
    pendingPointRef.current = null;
    setStored({ symbol, drawings: readSavedDrawings(symbol) });
  }, [symbol]);

  useEffect(() => {
    if (!drawingsReady || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(storageKey(symbol), JSON.stringify(stored.drawings));
    } catch {
      // Drawing persistence is best-effort when browser storage is unavailable.
    }
  }, [drawingsReady, stored.drawings, symbol]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !chartReady || !enabled) return;

    const onChartClick = (param: any) => {
      if (!modeRef.current || !param?.point || typeof param.time !== "number") return;
      const series = priceSeriesRef.current;
      if (!series || typeof series.coordinateToPrice !== "function") return;

      const price = Number(series.coordinateToPrice(param.point.y));
      const point = { time: param.time, price };
      if (
        !Number.isFinite(point.time) ||
        !Number.isFinite(point.price) ||
        point.time <= 0 ||
        point.price <= 0
      ) {
        return;
      }

      const firstPoint = pendingPointRef.current;
      if (!firstPoint) {
        pendingPointRef.current = point;
        setAwaitingEndPoint(true);
        return;
      }

      if (point.time === firstPoint.time) return;
      const start = point.time < firstPoint.time ? point : firstPoint;
      const end = point.time < firstPoint.time ? firstPoint : point;
      const drawing: ChartDrawing = {
        id: createDrawingId(),
        start,
        end,
        color: DRAWING_COLORS[currentDrawingsRef.current.length % DRAWING_COLORS.length]!,
      };

      pendingPointRef.current = null;
      setAwaitingEndPoint(false);
      setStored(current => {
        const drawings = current.symbol === symbol ? current.drawings : [];
        if (drawings.length >= DRAWING_LIMIT) return current;
        return { symbol, drawings: [...drawings, drawing] };
      });
    };

    chart.subscribeClick(onChartClick);
    return () => {
      try {
        chart.unsubscribeClick(onChartClick);
      } catch {
        // The chart may already have been disposed during a fullscreen change.
      }
    };
  }, [chartReady, chartRef, enabled, priceSeriesRef, symbol]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !chartReady || !drawingsReady || !enabled) return;

    for (const series of drawingSeriesRef.current) {
      try {
        chart.removeSeries(series);
      } catch {
        // Ignore series already removed with a replaced chart instance.
      }
    }
    drawingSeriesRef.current = [];

    for (const drawing of currentDrawings) {
      const series = chart.addSeries(LineSeries, {
        color: drawing.color,
        lineWidth: 2,
        crosshairMarkerVisible: false,
        lastValueVisible: false,
        priceLineVisible: false,
      });
      series.setData([
        { time: drawing.start.time as any, value: drawing.start.price },
        { time: drawing.end.time as any, value: drawing.end.price },
      ]);
      drawingSeriesRef.current.push(series);
    }

    return () => {
      for (const series of drawingSeriesRef.current) {
        try {
          chart.removeSeries(series);
        } catch {
          // The chart may have been disposed before React runs this cleanup.
        }
      }
      drawingSeriesRef.current = [];
    };
  }, [chartReady, chartRef, currentDrawings, drawingsReady, enabled]);

  const toggleDrawingMode = useCallback(() => {
    if (drawingMode) {
      pendingPointRef.current = null;
      setAwaitingEndPoint(false);
      setDrawingMode(false);
    } else {
      setDrawingMode(true);
    }
  }, [drawingMode]);

  const undoLastDrawing = useCallback(() => {
    setStored(current => {
      const drawings = current.symbol === symbol ? current.drawings : [];
      return { symbol, drawings: drawings.slice(0, -1) };
    });
  }, [symbol]);

  const clearDrawings = useCallback(() => {
    pendingPointRef.current = null;
    setAwaitingEndPoint(false);
    setStored({ symbol, drawings: [] });
  }, [symbol]);

  return {
    drawings: currentDrawings,
    drawingsReady,
    drawingMode,
    awaitingEndPoint,
    toggleDrawingMode,
    undoLastDrawing,
    clearDrawings,
  };
}
