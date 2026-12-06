import { useEffect, useId, useRef, useState } from "react";
import type { MutableRefObject, ReactElement } from "react";
import type { IChartApi, ISeriesApi } from "lightweight-charts";
import {
  createChartDrawingId,
  requiredDrawingPoints,
  type ChartDrawing,
  type ChartDrawingPoint,
  type ChartDrawingTool,
  type ChartDrawingType,
} from "./chartDrawingTypes";

interface PixelPoint {
  x: number;
  y: number;
}

interface PaneSize {
  width: number;
  height: number;
}

interface ChartDrawingSurfaceProps {
  chartRef: MutableRefObject<IChartApi | null>;
  priceSeriesRef: MutableRefObject<any>;
  containerRef: MutableRefObject<HTMLDivElement | null>;
  enabled: boolean;
  ready: boolean;
  symbol: string;
  tool: ChartDrawingTool;
  drawings: ChartDrawing[];
  selectedId: string | null;
  style: Pick<ChartDrawing, "color" | "width" | "dashed">;
  onSelect: (id: string | null) => void;
  onCreate: (drawing: ChartDrawing) => void;
  onEdit: (id: string, drawing: ChartDrawing) => void;
}

type PointerGesture =
  | {
      kind: "place";
      pointerId: number;
      point: ChartDrawingPoint;
      tool: ChartDrawingType;
    }
  | {
      kind: "brush";
      pointerId: number;
      points: ChartDrawingPoint[];
      lastPixel: PixelPoint;
    }
  | {
      kind: "move";
      pointerId: number;
      drawing: ChartDrawing;
      startPixel: PixelPoint;
    }
  | {
      kind: "anchor";
      pointerId: number;
      drawing: ChartDrawing;
      anchorIndex: number;
    };

interface HitResult {
  id: string;
  anchorIndex: number | null;
}

const FIB_RETRACEMENT_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_EXTENSION_LEVELS = [0, 0.618, 1, 1.272, 1.618, 2, 2.618];
const POINTER_HIT_RADIUS = 11;
const BRUSH_SAMPLE_DISTANCE = 4;
const BRUSH_POINT_LIMIT = 500;

function anchorIndices(drawing: ChartDrawing): number[] {
  if (drawing.type === "brush" && drawing.points.length > 2) {
    return [0, drawing.points.length - 1];
  }
  return drawing.points.map((_, index) => index);
}

function chartTimeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!value || typeof value !== "object") return null;
  const date = value as { year?: number; month?: number; day?: number };
  if (
    !Number.isInteger(date.year) ||
    !Number.isInteger(date.month) ||
    !Number.isInteger(date.day)
  ) {
    return null;
  }
  return Date.UTC(date.year!, date.month! - 1, date.day!) / 1000;
}

function pointToPixel(
  chart: IChartApi,
  series: ISeriesApi<any> | any,
  point: ChartDrawingPoint,
): PixelPoint | null {
  const timeScale = chart.timeScale();
  const index = timeScale.timeToIndex(point.time as any, true);
  const x = index == null ? null : timeScale.logicalToCoordinate(index as any);
  const y = series.priceToCoordinate(point.price);
  if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function pixelToPoint(
  chart: IChartApi,
  series: ISeriesApi<any> | any,
  pixel: PixelPoint,
  size: PaneSize,
): ChartDrawingPoint | null {
  const x = Math.max(0, Math.min(size.width - 1, pixel.x));
  const y = Math.max(0, Math.min(size.height - 1, pixel.y));
  const time = chartTimeNumber(chart.timeScale().coordinateToTime(x));
  const price = Number(series.coordinateToPrice(y));
  if (time == null || !Number.isFinite(price) || price <= 0) return null;
  return { time, price };
}

function lineEndpoints(
  a: PixelPoint,
  b: PixelPoint,
  width: number,
  extendLeft: boolean,
  extendRight: boolean,
): [PixelPoint, PixelPoint] {
  if (!extendLeft && !extendRight) return [a, b];
  const dx = b.x - a.x;
  if (Math.abs(dx) < 0.001) return [a, b];
  const dy = b.y - a.y;
  const x1 = extendLeft ? 0 : a.x;
  const x2 = extendRight ? width : b.x;
  return [
    { x: x1, y: a.y + ((x1 - a.x) * dy) / dx },
    { x: x2, y: a.y + ((x2 - a.x) * dy) / dx },
  ];
}

function channelPixels(
  points: PixelPoint[],
): { baseline: [PixelPoint, PixelPoint]; parallel: [PixelPoint, PixelPoint]; sides: Array<[PixelPoint, PixelPoint]> } | null {
  if (points.length < 3) return null;
  const [a, b, c] = points;
  if (!a || !b || !c) return null;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < 1) return null;
  const projectionScale = ((c.x - a.x) * dx + (c.y - a.y) * dy) / lengthSquared;
  const projection = { x: a.x + projectionScale * dx, y: a.y + projectionScale * dy };
  const offset = { x: c.x - projection.x, y: c.y - projection.y };
  const parallelA = { x: a.x + offset.x, y: a.y + offset.y };
  const parallelB = { x: b.x + offset.x, y: b.y + offset.y };
  return {
    baseline: [a, b],
    parallel: [parallelA, parallelB],
    sides: [[a, parallelA], [b, parallelB]],
  };
}

function projectedPoints(
  drawing: ChartDrawing,
  chart: IChartApi,
  series: ISeriesApi<any> | any,
): PixelPoint[] | null {
  const points = drawing.points.map(point => pointToPixel(chart, series, point));
  return points.every((point): point is PixelPoint => point !== null) ? points : null;
}

function drawingSegments(
  drawing: ChartDrawing,
  points: PixelPoint[],
  width: number,
  height: number,
  series: ISeriesApi<any> | any,
): Array<[PixelPoint, PixelPoint]> {
  const [a, b, c] = points;
  if (drawing.type === "horizontal" && a) return [[{ x: 0, y: a.y }, { x: width, y: a.y }]];
  if (drawing.type === "vertical" && a) return [[{ x: a.x, y: 0 }, { x: a.x, y: height }]];
  if ((drawing.type === "trendline" || drawing.type === "ray") && a && b) {
    return [lineEndpoints(a, b, width, drawing.extendLeft, drawing.extendRight)];
  }
  if (drawing.type === "channel" && a && b && c) {
    const channel = channelPixels(points);
    if (!channel) return [];
    const extendRight = drawing.extendRight;
    const extended = [
      lineEndpoints(...channel.baseline, width, drawing.extendLeft, extendRight),
      lineEndpoints(...channel.parallel, width, drawing.extendLeft, extendRight),
      ...channel.sides,
    ];
    return extended;
  }
  if (
    (drawing.type === "fib-retracement" && a && b) ||
    (drawing.type === "fib-extension" && a && b && c)
  ) {
    const isExtension = drawing.type === "fib-extension";
    const levels = isExtension ? FIB_EXTENSION_LEVELS : FIB_RETRACEMENT_LEVELS;
    const defaultStartX = isExtension ? c!.x : Math.min(a.x, b.x);
    const startX = drawing.extendLeft ? 0 : defaultStartX;
    const endX = drawing.extendRight ? width : (isExtension ? Math.max(c!.x, b.x) : Math.max(a.x, b.x));
    return levels.flatMap(level => {
      const price = isExtension
        ? drawing.points[2]!.price + (drawing.points[1]!.price - drawing.points[0]!.price) * level
        : drawing.points[0]!.price + (drawing.points[1]!.price - drawing.points[0]!.price) * level;
      const y = series.priceToCoordinate(price);
      return y == null || !Number.isFinite(y)
        ? []
        : [[{ x: startX, y }, { x: endX, y }] as [PixelPoint, PixelPoint]];
    });
  }
  if (drawing.type === "rectangle" && a && b) {
    const left = Math.min(a.x, b.x);
    const right = Math.max(a.x, b.x);
    const top = Math.min(a.y, b.y);
    const bottom = Math.max(a.y, b.y);
    return [
      [{ x: left, y: top }, { x: right, y: top }],
      [{ x: right, y: top }, { x: right, y: bottom }],
      [{ x: right, y: bottom }, { x: left, y: bottom }],
      [{ x: left, y: bottom }, { x: left, y: top }],
    ];
  }
  if (drawing.type === "brush") {
    return points.slice(1).flatMap((point, index) => {
      const previous = points[index];
      return previous ? [[previous, point] as [PixelPoint, PixelPoint]] : [];
    });
  }
  if (drawing.type === "text" && a) return [[a, a]];
  return [];
}

function distanceToSegment(point: PixelPoint, a: PixelPoint, b: PixelPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(point.x - a.x, point.y - a.y);
  const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function hitTestDrawings(
  drawings: ChartDrawing[],
  chart: IChartApi,
  series: ISeriesApi<any> | any,
  point: PixelPoint,
  width: number,
  height: number,
): HitResult | null {
  for (const drawing of [...drawings].reverse()) {
    const pixels = projectedPoints(drawing, chart, series);
    if (!pixels) continue;
    for (const index of anchorIndices(drawing)) {
      if (Math.hypot(point.x - pixels[index]!.x, point.y - pixels[index]!.y) <= POINTER_HIT_RADIUS) {
        return { id: drawing.id, anchorIndex: index };
      }
    }
    const segments = drawingSegments(drawing, pixels, width, height, series);
    if (segments.some(([a, b]) => distanceToSegment(point, a, b) <= 8)) {
      return { id: drawing.id, anchorIndex: null };
    }
    if (drawing.type === "rectangle" && pixels[0] && pixels[1]) {
      const left = Math.min(pixels[0].x, pixels[1].x);
      const right = Math.max(pixels[0].x, pixels[1].x);
      const top = Math.min(pixels[0].y, pixels[1].y);
      const bottom = Math.max(pixels[0].y, pixels[1].y);
      if (point.x >= left && point.x <= right && point.y >= top && point.y <= bottom) {
        return { id: drawing.id, anchorIndex: null };
      }
    }
    if (drawing.type === "text" && pixels[0]) {
      const textWidth = Math.min(220, Math.max(52, (drawing.text?.length ?? 8) * 7 + 16));
      if (
        point.x >= pixels[0].x &&
        point.x <= pixels[0].x + textWidth &&
        point.y >= pixels[0].y - 24 &&
        point.y <= pixels[0].y + 8
      ) {
        return { id: drawing.id, anchorIndex: null };
      }
    }
  }
  return null;
}

function drawingFromPoints(
  type: ChartDrawingType,
  points: ChartDrawingPoint[],
  style: Pick<ChartDrawing, "color" | "width" | "dashed">,
  text?: string,
): ChartDrawing {
  const sortedPoints = points.map(point => ({ ...point }));
  if ((type === "trendline" || type === "ray") && sortedPoints.length >= 2 && sortedPoints[0]!.time > sortedPoints[1]!.time) {
    [sortedPoints[0], sortedPoints[1]] = [sortedPoints[1]!, sortedPoints[0]!];
  }
  return {
    id: createChartDrawingId(),
    type,
    points: sortedPoints,
    color: style.color,
    width: style.width,
    dashed: style.dashed,
    extendLeft: false,
    extendRight: type === "ray" || type === "fib-extension",
    ...(text ? { text } : {}),
  };
}

function translateDrawing(
  drawing: ChartDrawing,
  delta: PixelPoint,
  chart: IChartApi,
  series: ISeriesApi<any> | any,
  size: PaneSize,
): ChartDrawing {
  return {
    ...drawing,
    points: drawing.points.map(point => {
      const pixel = pointToPixel(chart, series, point);
      return pixelToPoint(chart, series, pixel ? {
        x: pixel.x + delta.x,
        y: pixel.y + delta.y,
      } : { x: 0, y: 0 }, size) ?? point;
    }),
  };
}

function renderDrawing(
  drawing: ChartDrawing,
  chart: IChartApi,
  series: ISeriesApi<any> | any,
  width: number,
  height: number,
  selected: boolean,
): ReactElement | null {
  const points = projectedPoints(drawing, chart, series);
  if (!points) return null;
  const segments = drawingSegments(drawing, points, width, height, series);
  const common = {
    stroke: drawing.color,
    strokeWidth: drawing.width,
    strokeDasharray: drawing.dashed ? "7 5" : undefined,
    vectorEffect: "non-scaling-stroke" as const,
  };
  let shape: ReactElement | null = null;

  if (drawing.type === "horizontal" && points[0]) {
    shape = <line x1={0} y1={points[0].y} x2={width} y2={points[0].y} {...common} />;
  } else if (drawing.type === "vertical" && points[0]) {
    shape = <line x1={points[0].x} y1={0} x2={points[0].x} y2={height} {...common} />;
  } else if ((drawing.type === "trendline" || drawing.type === "ray") && segments[0]) {
    const [a, b] = segments[0];
    shape = <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} {...common} />;
  } else if (drawing.type === "channel" && points.length >= 3) {
    const channel = channelPixels(points);
    if (channel) {
      const baseline = lineEndpoints(...channel.baseline, width, drawing.extendLeft, drawing.extendRight);
      const parallel = lineEndpoints(...channel.parallel, width, drawing.extendLeft, drawing.extendRight);
      shape = (
        <g {...common}>
          <line x1={baseline[0].x} y1={baseline[0].y} x2={baseline[1].x} y2={baseline[1].y} />
          <line x1={parallel[0].x} y1={parallel[0].y} x2={parallel[1].x} y2={parallel[1].y} />
          <line x1={channel.sides[0]![0].x} y1={channel.sides[0]![0].y} x2={channel.sides[0]![1].x} y2={channel.sides[0]![1].y} opacity={0.55} />
          <line x1={channel.sides[1]![0].x} y1={channel.sides[1]![0].y} x2={channel.sides[1]![1].x} y2={channel.sides[1]![1].y} opacity={0.55} />
        </g>
      );
    }
  } else if ((drawing.type === "fib-retracement" || drawing.type === "fib-extension") && points[0] && points[1]) {
    const levels = drawing.type === "fib-extension" ? FIB_EXTENSION_LEVELS : FIB_RETRACEMENT_LEVELS;
    shape = (
      <g>
        {segments.map(([a, b], index) => {
          const label = `${(levels[index]! * 100).toFixed(levels[index]! % 1 === 0 ? 0 : 1)}%`;
          return (
            <g key={`${drawing.id}-level-${index}`}>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} {...common} opacity={0.82} />
              <text x={b.x - 4} y={b.y - 3} textAnchor="end" fill={drawing.color} fontSize={10}>{label}</text>
            </g>
          );
        })}
        <line x1={points[0].x} y1={points[0].y} x2={points[1].x} y2={points[1].y} {...common} opacity={0.5} />
        {drawing.type === "fib-extension" && points[2] && (
          <line x1={points[1].x} y1={points[1].y} x2={points[2].x} y2={points[2].y} {...common} opacity={0.5} />
        )}
      </g>
    );
  } else if (drawing.type === "rectangle" && points[0] && points[1]) {
    const left = Math.min(points[0].x, points[1].x);
    const top = Math.min(points[0].y, points[1].y);
    shape = (
      <rect
        x={left}
        y={top}
        width={Math.max(1, Math.abs(points[1].x - points[0].x))}
        height={Math.max(1, Math.abs(points[1].y - points[0].y))}
        fill={drawing.color}
        fillOpacity={0.08}
        {...common}
      />
    );
  } else if (drawing.type === "brush") {
    const path = points.map((point, index) => `${index ? "L" : "M"} ${point.x} ${point.y}`).join(" ");
    shape = <path d={path} fill="none" strokeLinecap="round" strokeLinejoin="round" {...common} />;
  } else if (drawing.type === "text" && points[0]) {
    const label = drawing.text ?? "";
    const widthEstimate = Math.min(220, Math.max(52, label.length * 7 + 16));
    shape = (
      <g>
        <rect x={points[0].x} y={points[0].y - 22} width={widthEstimate} height={25} rx={4} fill="#0b0f18" fillOpacity={0.92} stroke={drawing.color} />
        <text x={points[0].x + 8} y={points[0].y - 6} fill={drawing.color} fontSize={12}>{label}</text>
      </g>
    );
  }

  return (
    <g key={drawing.id}>
      {shape}
      {selected && anchorIndices(drawing).map(index => (
        <circle
          key={`${drawing.id}-handle-${index}`}
          cx={points[index]!.x}
          cy={points[index]!.y}
          r={5}
          fill="#ffffff"
          stroke={drawing.color}
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </g>
  );
}

export function ChartDrawingSurface({
  chartRef,
  priceSeriesRef,
  containerRef,
  enabled,
  ready,
  symbol,
  tool,
  drawings,
  selectedId,
  style,
  onSelect,
  onCreate,
  onEdit,
}: ChartDrawingSurfaceProps) {
  const clipId = useId().replace(/:/g, "");
  const [paneSize, setPaneSize] = useState<PaneSize>({ width: 0, height: 0 });
  const [draftPoints, setDraftPoints] = useState<ChartDrawingPoint[]>([]);
  const [cursorPoint, setCursorPoint] = useState<ChartDrawingPoint | null>(null);
  const [editPreview, setEditPreview] = useState<ChartDrawing | null>(null);
  const [renderRevision, setRenderRevision] = useState(0);
  const gestureRef = useRef<PointerGesture | null>(null);
  const draftRef = useRef<ChartDrawingPoint[]>([]);
  const editPreviewRef = useRef<ChartDrawing | null>(null);
  const currentRef = useRef({ enabled, symbol, tool, drawings, selectedId, style, onSelect, onCreate, onEdit });

  currentRef.current = { enabled, symbol, tool, drawings, selectedId, style, onSelect, onCreate, onEdit };
  draftRef.current = draftPoints;
  editPreviewRef.current = editPreview;

  useEffect(() => {
    draftRef.current = [];
    setDraftPoints([]);
    setCursorPoint(null);
    setEditPreview(null);
    gestureRef.current = null;
    onSelect(null);
  }, [symbol, enabled, onSelect]);

  useEffect(() => {
    const chart = chartRef.current;
    const container = containerRef.current;
    if (!chart || !ready || !container) {
      setPaneSize({ width: 0, height: 0 });
      return;
    }
    let frame = 0;
    const measure = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        // An empty candle response can dispose/recreate the chart before this
        // queued measurement runs. Never inspect a detached chart or pane.
        if (chartRef.current !== chart || chart.panes().length === 0) return;
        const size = chart.paneSize();
        setPaneSize(previous =>
          previous.width === size.width && previous.height === size.height
            ? previous
            : { width: size.width, height: size.height },
        );
        setRenderRevision(revision => revision + 1);
      });
    };
    const timeScale = chart.timeScale();
    timeScale.subscribeVisibleLogicalRangeChange(measure);
    timeScale.subscribeVisibleTimeRangeChange(measure);
    timeScale.subscribeSizeChange(measure);
    chart.subscribeCrosshairMove(measure);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(container);
    measure();
    return () => {
      timeScale.unsubscribeVisibleLogicalRangeChange(measure);
      timeScale.unsubscribeVisibleTimeRangeChange(measure);
      timeScale.unsubscribeSizeChange(measure);
      chart.unsubscribeCrosshairMove(measure);
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [chartRef, containerRef, ready]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !ready || !enabled) return;

    const getPoint = (event: PointerEvent): { pixel: PixelPoint; point: ChartDrawingPoint } | null => {
      const chart = chartRef.current;
      const series = priceSeriesRef.current;
      if (!chart || !series || paneSize.width <= 0 || paneSize.height <= 0) return null;
      const rect = container.getBoundingClientRect();
      const pixel = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      if (pixel.x < 0 || pixel.x > paneSize.width || pixel.y < 0 || pixel.y > paneSize.height) return null;
      const point = pixelToPoint(chart, series, pixel, paneSize);
      return point ? { pixel, point } : null;
    };

    const placePoint = (type: ChartDrawingType, point: ChartDrawingPoint) => {
      if (type === "horizontal" || type === "vertical") {
        onCreate(drawingFromPoints(type, [point], style));
        return;
      }
      if (type === "text") {
        const label = window.prompt("Enter chart label");
        if (label?.trim()) onCreate(drawingFromPoints(type, [point], style, label.trim().slice(0, 120)));
        return;
      }
      const next = [...draftRef.current, point];
      const needed = requiredDrawingPoints(type);
      draftRef.current = next;
      if (next.length >= needed) {
        onCreate(drawingFromPoints(type, next.slice(0, needed), style));
        draftRef.current = [];
        setDraftPoints([]);
      } else {
        setDraftPoints(next);
      }
    };

    const capture = (event: PointerEvent) => {
      try {
        container.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture may be unavailable in an embedded preview.
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 && event.pointerType !== "touch") return;
      const current = currentRef.current;
      const located = getPoint(event);
      const chart = chartRef.current;
      const series = priceSeriesRef.current;
      if (!located || !chart || !series) return;

      if (current.tool === "select") {
        const hit = hitTestDrawings(current.drawings, chart, series, located.pixel, paneSize.width, paneSize.height);
        if (!hit) {
          current.onSelect(null);
          return;
        }
        const drawing = current.drawings.find(item => item.id === hit.id);
        if (!drawing) return;
        event.preventDefault();
        event.stopPropagation();
        capture(event);
        container.focus({ preventScroll: true });
        current.onSelect(drawing.id);
        if (hit.anchorIndex == null) {
          gestureRef.current = {
            kind: "move",
            pointerId: event.pointerId,
            drawing,
            startPixel: located.pixel,
          };
        } else {
          gestureRef.current = {
            kind: "anchor",
            pointerId: event.pointerId,
            drawing,
            anchorIndex: hit.anchorIndex,
          };
        }
        return;
      }

      const type = current.tool as ChartDrawingType;
      event.preventDefault();
      event.stopPropagation();
      capture(event);
      container.focus({ preventScroll: true });
      setCursorPoint(located.point);
      if (type === "brush") {
        gestureRef.current = {
          kind: "brush",
          pointerId: event.pointerId,
          points: [located.point],
          lastPixel: located.pixel,
        };
      } else {
        gestureRef.current = {
          kind: "place",
          pointerId: event.pointerId,
          point: located.point,
          tool: type,
        };
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const current = currentRef.current;
      const located = getPoint(event);
      const gesture = gestureRef.current;
      if (!located) {
        if (!gesture) setCursorPoint(null);
        return;
      }
      if (!gesture) {
        if (current.tool !== "select") setCursorPoint(located.point);
        return;
      }
      if (gesture.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const chart = chartRef.current;
      const series = priceSeriesRef.current;
      if (!chart || !series) return;

      if (gesture.kind === "brush") {
        if (
          gesture.points.length >= BRUSH_POINT_LIMIT ||
          Math.hypot(located.pixel.x - gesture.lastPixel.x, located.pixel.y - gesture.lastPixel.y) < BRUSH_SAMPLE_DISTANCE
        ) return;
        gesture.points.push(located.point);
        gesture.lastPixel = located.pixel;
        const preview = drawingFromPoints("brush", gesture.points, current.style);
        setEditPreview(preview);
        return;
      }
      if (gesture.kind === "move") {
        const delta = {
          x: located.pixel.x - gesture.startPixel.x,
          y: located.pixel.y - gesture.startPixel.y,
        };
        setEditPreview(translateDrawing(gesture.drawing, delta, chart, series, paneSize));
        return;
      }
      if (gesture.kind === "anchor") {
        const points = gesture.drawing.points.map((point, index) => {
          if (index !== gesture.anchorIndex) return point;
          const replacement = located.point;
          if (gesture.drawing.type === "horizontal") return { ...point, price: replacement.price };
          if (gesture.drawing.type === "vertical") return { ...point, time: replacement.time };
          return replacement;
        });
        setEditPreview({ ...gesture.drawing, points });
      }
    };

    const onPointerUp = (event: PointerEvent) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const current = currentRef.current;
      const located = getPoint(event);

      if (gesture.kind === "brush") {
        if (gesture.points.length >= 2) {
          onCreate(drawingFromPoints("brush", gesture.points, current.style));
        }
      } else if (gesture.kind === "place") {
        const finalPoint = located?.point ?? gesture.point;
        placePoint(gesture.tool, finalPoint);
      } else if (editPreviewRef.current) {
        onEdit(gesture.drawing.id, editPreviewRef.current);
      }

      gestureRef.current = null;
      editPreviewRef.current = null;
      setEditPreview(null);
      try {
        if (container.hasPointerCapture(event.pointerId)) container.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore browsers that lost pointer capture during a route transition.
      }
    };

    const onPointerCancel = (event: PointerEvent) => {
      if (gestureRef.current?.pointerId !== event.pointerId) return;
      gestureRef.current = null;
      editPreviewRef.current = null;
      setEditPreview(null);
    };

    const onPointerLeave = () => {
      if (!gestureRef.current) setCursorPoint(null);
    };

    container.addEventListener("pointerdown", onPointerDown, true);
    container.addEventListener("pointermove", onPointerMove, true);
    container.addEventListener("pointerup", onPointerUp, true);
    container.addEventListener("pointercancel", onPointerCancel, true);
    container.addEventListener("pointerleave", onPointerLeave, true);
    return () => {
      container.removeEventListener("pointerdown", onPointerDown, true);
      container.removeEventListener("pointermove", onPointerMove, true);
      container.removeEventListener("pointerup", onPointerUp, true);
      container.removeEventListener("pointercancel", onPointerCancel, true);
      container.removeEventListener("pointerleave", onPointerLeave, true);
      gestureRef.current = null;
    };
  }, [chartRef, containerRef, enabled, onCreate, onEdit, paneSize, priceSeriesRef, ready, style]);

  useEffect(() => {
    draftRef.current = [];
    setDraftPoints([]);
  }, [tool]);

  const chart = chartRef.current;
  const series = priceSeriesRef.current;
  if (!enabled || !ready || !chart || !series || paneSize.width <= 0 || paneSize.height <= 0) return null;

  const renderDrawings = editPreview
    ? drawings.map(drawing => drawing.id === editPreview.id ? editPreview : drawing)
    : drawings;
  const draftDrawing = (() => {
    if (tool === "select" || tool === "text" || tool === "horizontal" || tool === "vertical") return null;
    const gesture = gestureRef.current;
    if (gesture?.kind === "brush") return drawingFromPoints("brush", gesture.points, style);
    if (!draftPoints.length || !cursorPoint) return null;
    const needed = requiredDrawingPoints(tool);
    return drawingFromPoints(tool, [...draftPoints, cursorPoint].slice(0, needed), style);
  })();

  return (
    <svg
      className="absolute left-0 top-0 z-[8] overflow-hidden pointer-events-none"
      width={paneSize.width}
      height={paneSize.height}
      viewBox={`0 0 ${paneSize.width} ${paneSize.height}`}
      aria-hidden="true"
      data-testid="chart-drawing-surface"
      data-render-revision={renderRevision}
    >
      <defs>
        <clipPath id={clipId}>
          <rect width={paneSize.width} height={paneSize.height} />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        {renderDrawings.map(drawing => renderDrawing(
          drawing,
          chart,
          series,
          paneSize.width,
          paneSize.height,
          selectedId === drawing.id,
        ))}
        {draftDrawing && renderDrawing(draftDrawing, chart, series, paneSize.width, paneSize.height, false)}
      </g>
    </svg>
  );
}
