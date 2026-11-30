export type ChartDrawingTool =
  | "select"
  | "trendline"
  | "ray"
  | "horizontal"
  | "vertical"
  | "channel"
  | "fib-retracement"
  | "fib-extension"
  | "brush"
  | "rectangle"
  | "text";

export type ChartDrawingType = Exclude<ChartDrawingTool, "select">;

export interface ChartDrawingPoint {
  time: number;
  price: number;
}

export interface ChartDrawing {
  id: string;
  type: ChartDrawingType;
  points: ChartDrawingPoint[];
  color: string;
  width: 1 | 2 | 3;
  dashed: boolean;
  extendLeft: boolean;
  extendRight: boolean;
  text?: string;
}

export const CHART_DRAWING_COLORS = [
  "#f59e0b",
  "#38bdf8",
  "#fb7185",
  "#a78bfa",
  "#34d399",
  "#f472b6",
] as const;

export const CHART_DRAWING_TOOLS: Array<{
  id: ChartDrawingTool;
  label: string;
  title: string;
}> = [
  { id: "select", label: "Select", title: "Select or move a drawing" },
  { id: "trendline", label: "Line", title: "Draw a trend line" },
  { id: "ray", label: "Ray", title: "Draw a ray" },
  { id: "horizontal", label: "H", title: "Draw a horizontal price line" },
  { id: "vertical", label: "V", title: "Draw a vertical time line" },
  { id: "channel", label: "Channel", title: "Draw a parallel channel" },
  { id: "fib-retracement", label: "Fib", title: "Draw Fibonacci retracement levels" },
  { id: "fib-extension", label: "Ext", title: "Draw Fibonacci extension levels" },
  { id: "brush", label: "Brush", title: "Draw a freehand brush mark" },
  { id: "rectangle", label: "Box", title: "Draw a rectangle" },
  { id: "text", label: "Text", title: "Add a text label" },
];

export function requiredDrawingPoints(type: ChartDrawingType): number {
  switch (type) {
    case "horizontal":
    case "vertical":
    case "text":
      return 1;
    case "channel":
    case "fib-extension":
      return 3;
    case "trendline":
    case "ray":
    case "fib-retracement":
    case "rectangle":
    case "brush":
      return 2;
  }
}

export function isChartDrawing(value: unknown): value is ChartDrawing {
  if (!value || typeof value !== "object") return false;
  const drawing = value as Partial<ChartDrawing>;
  const validTypes: ChartDrawingType[] = [
    "trendline",
    "ray",
    "horizontal",
    "vertical",
    "channel",
    "fib-retracement",
    "fib-extension",
    "brush",
    "rectangle",
    "text",
  ];
  if (
    typeof drawing.id !== "string" ||
    typeof drawing.type !== "string" ||
    !validTypes.includes(drawing.type as ChartDrawingType) ||
    !Array.isArray(drawing.points) ||
    !drawing.points.length ||
    typeof drawing.color !== "string" ||
    ![1, 2, 3].includes(drawing.width as number) ||
    typeof drawing.dashed !== "boolean" ||
    typeof drawing.extendLeft !== "boolean" ||
    typeof drawing.extendRight !== "boolean"
  ) {
    return false;
  }
  const type = drawing.type as ChartDrawingType;
  if (type === "text" && typeof drawing.text !== "string") return false;
  if (
    (type === "channel" || type === "fib-extension") &&
    drawing.points.length !== 3
  ) {
    return false;
  }
  if (
    ["trendline", "ray", "fib-retracement", "rectangle"].includes(type) &&
    drawing.points.length !== 2
  ) {
    return false;
  }
  if (
    ["horizontal", "vertical", "text"].includes(type) &&
    drawing.points.length !== 1
  ) {
    return false;
  }
  return drawing.points.every(point =>
    !!point &&
    Number.isFinite(point.time) &&
    Number.isFinite(point.price) &&
    point.time > 0 &&
    point.price > 0,
  );
}

export function createChartDrawingId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
