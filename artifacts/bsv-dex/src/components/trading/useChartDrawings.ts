import { useCallback, useEffect, useRef, useState } from "react";
import {
  createChartDrawingId,
  isChartDrawing,
  type ChartDrawing,
} from "./chartDrawingTypes";

interface StoredDrawings {
  symbol: string;
  drawings: ChartDrawing[];
}

interface DrawingHistory {
  past: ChartDrawing[][];
  future: ChartDrawing[][];
}

const DRAWING_LIMIT = 100;

function storageKey(symbol: string): string {
  return `orahdex-chart-drawings:v2:${encodeURIComponent(symbol)}`;
}

function legacyStorageKey(symbol: string): string {
  return `orahdex-chart-drawings:v1:${encodeURIComponent(symbol)}`;
}

function readSavedDrawings(symbol: string): ChartDrawing[] {
  if (typeof window === "undefined") return [];
  try {
    const current = JSON.parse(window.localStorage.getItem(storageKey(symbol)) ?? "null");
    const rows = Array.isArray(current) ? current : current?.drawings;
    if (Array.isArray(rows)) {
      return rows.filter(isChartDrawing).slice(-DRAWING_LIMIT);
    }

    const legacy = JSON.parse(window.localStorage.getItem(legacyStorageKey(symbol)) ?? "[]");
    if (!Array.isArray(legacy)) return [];
    return legacy.flatMap((line: any) => {
      const first = line?.start;
      const second = line?.end;
      if (
        !Number.isFinite(first?.time) ||
        !Number.isFinite(first?.price) ||
        !Number.isFinite(second?.time) ||
        !Number.isFinite(second?.price) ||
        first.time === second.time ||
        first.price <= 0 ||
        second.price <= 0
      ) {
        return [];
      }
      const points = first.time < second.time ? [first, second] : [second, first];
      return [{
        id: typeof line.id === "string" ? line.id : createChartDrawingId(),
        type: "trendline" as const,
        points,
        color: typeof line.color === "string" ? line.color : "#f59e0b",
        width: 2 as const,
        dashed: false,
        extendLeft: false,
        extendRight: false,
      }];
    }).slice(-DRAWING_LIMIT);
  } catch {
    return [];
  }
}

export function useChartDrawings(symbol: string) {
  const [stored, setStored] = useState<StoredDrawings>(() => ({
    symbol,
    drawings: readSavedDrawings(symbol),
  }));
  const historyRef = useRef<DrawingHistory>({ past: [], future: [] });
  const drawings = stored.symbol === symbol ? stored.drawings : [];
  const drawingsRef = useRef(drawings);
  const drawingsReady = stored.symbol === symbol;
  drawingsRef.current = drawings;

  useEffect(() => {
    historyRef.current = { past: [], future: [] };
    setStored({ symbol, drawings: readSavedDrawings(symbol) });
  }, [symbol]);

  useEffect(() => {
    if (!drawingsReady || typeof window === "undefined") return;
    try {
      window.localStorage.setItem(storageKey(symbol), JSON.stringify({
        version: 2,
        drawings: stored.drawings,
      }));
    } catch {
      // Drawing persistence is best-effort when browser storage is unavailable.
    }
  }, [drawingsReady, stored.drawings, symbol]);

  const commitDrawings = useCallback((next: ChartDrawing[]) => {
    if (stored.symbol !== symbol) return;
    const current = drawingsRef.current;
    if (current === next) return;
    historyRef.current = {
      past: [...historyRef.current.past, current].slice(-DRAWING_LIMIT),
      future: [],
    };
    drawingsRef.current = next.slice(-DRAWING_LIMIT);
    setStored({ symbol, drawings: drawingsRef.current });
  }, [stored.symbol, symbol]);

  const updateDrawing = useCallback((id: string, patch: Partial<ChartDrawing>) => {
    const current = drawingsRef.current;
    const next = current.map(drawing =>
      drawing.id === id ? { ...drawing, ...patch, id: drawing.id } : drawing,
    );
    if (next.some((drawing, index) => drawing !== current[index])) commitDrawings(next);
  }, [commitDrawings]);

  const deleteDrawing = useCallback((id: string) => {
    commitDrawings(drawingsRef.current.filter(drawing => drawing.id !== id));
  }, [commitDrawings]);

  const undo = useCallback(() => {
    const { past, future } = historyRef.current;
    if (!past.length) return;
    const previous = past[past.length - 1]!;
    historyRef.current = {
      past: past.slice(0, -1),
      future: [drawingsRef.current, ...future].slice(0, DRAWING_LIMIT),
    };
    drawingsRef.current = previous;
    setStored({ symbol, drawings: previous });
  }, [symbol]);

  const redo = useCallback(() => {
    const { past, future } = historyRef.current;
    if (!future.length) return;
    const next = future[0]!;
    historyRef.current = {
      past: [...past, drawingsRef.current].slice(-DRAWING_LIMIT),
      future: future.slice(1),
    };
    drawingsRef.current = next;
    setStored({ symbol, drawings: next });
  }, [symbol]);

  return {
    drawings,
    drawingsReady,
    canUndo: historyRef.current.past.length > 0,
    canRedo: historyRef.current.future.length > 0,
    commitDrawings,
    updateDrawing,
    deleteDrawing,
    undo,
    redo,
    clearDrawings: () => commitDrawings([]),
  };
}
