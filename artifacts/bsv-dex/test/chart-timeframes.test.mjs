import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import ts from "typescript";
const require = createRequire(import.meta.url);
const source = await readFile(new URL("../src/lib/chartTimeframes.ts", import.meta.url), "utf8");
const api = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: api });
const plain = value => JSON.parse(JSON.stringify(value));
const now = Date.parse("2026-11-29T08:00:00Z") / 1000;

test("confirmed execution candles never take an online close or invent a current candle", () => {
  const fills = [{ time: now - 7200, open: 0.0000005, high: 0.0000005,
    low: 0.0000005, close: 0.0000005, volume: 375 }];
  const result = api.chartCandlesForSource(fills, 0.00000167, "1h", true, now);
  assert.equal(result, fills);
  assert.equal(result.length, 1);
  assert.equal(result[0].close, 0.0000005);
  assert.equal(result[0].volume, 375);
  assert.equal(api.chartCandlesForSource([], 0.00000167, "1h", true, now).length, 0);
  const reference = api.chartCandlesForSource(fills, 0.00000167, "1h", false, now);
  assert.equal(reference.at(-1).close, 0.00000167);
  assert.equal(fills[0].close, 0.0000005);
});

test("new charts start with independent one-hour candles and a one-day view", () => {
  assert.deepEqual(plain(api.readChartPreferences(null, null)), { interval: "1h", range: "1D" });
});
test("stored view and candle selections survive refresh without changing each other", () => {
  assert.deepEqual(plain(api.readChartPreferences("1h", "6M")), { interval: "1h", range: "6M" });
  assert.deepEqual(plain(api.readChartPreferences("1m", "1M")), { interval: "1m", range: "1M" });
  assert.deepEqual(plain(api.readChartPreferences("1M", "1Y")), { interval: "1M", range: "1Y" });
});
test("old year presets migrate once to separate interval and view values", () => {
  assert.deepEqual(plain(api.readChartPreferences("1Y", null)), { interval: "1d", range: "1Y" });
  assert.deepEqual(plain(api.readChartPreferences("5Y", null)), { interval: "1w", range: "5Y" });
  assert.deepEqual(plain(api.readChartPreferences("All", null)), { interval: "1M", range: "All" });
  assert.deepEqual(plain(api.readChartPreferences("1Y", "1W")), { interval: "1d", range: "1W" });
});
test("invalid persisted values do not become unsupported API intervals", () => {
  assert.deepEqual(plain(api.readChartPreferences("Auto", "6m")), { interval: "1h", range: "1D" });
});
test("one-day and one-week views both retain one-hour candles", () => {
  const day = api.chartFetchPlan("1h", "1D", now);
  const week = api.chartFetchPlan("1h", "1W", now);
  assert.equal(day.interval, "1h"); assert.equal(day.limit, 26);
  assert.equal(week.interval, "1h"); assert.equal(week.limit, 170);
  assert.equal(day.limited, false); assert.equal(week.limited, false);
});
test("one-month history expands the request without changing the selected candle interval", () => {
  const month = api.chartFetchPlan("1h", "1M", now);
  assert.equal(month.interval, "1h");
  assert.ok(month.limit > 170 && month.limit <= 1500);
  assert.equal(month.limited, false);
});
test("six months of daily candles uses daily data rather than switching to weekly candles", () => {
  const plan = api.chartFetchPlan("1d", "6M", now);
  assert.equal(plan.interval, "1d");
  assert.ok(plan.limit >= 182 && plan.limit <= 188);
  assert.equal(plan.limited, false);
});
test("large minute-candle views stay at the selected interval and expose a bounded history limit", () => {
  const plan = api.chartFetchPlan("1m", "6M", now);
  assert.equal(plan.interval, "1m");
  assert.equal(plan.limit, 1500);
  assert.ok(plan.required > plan.limit);
  assert.equal(plan.limited, true);
  const all = api.chartFetchPlan("1h", "All", now);
  assert.equal(all.interval, "1h"); assert.equal(all.limit, 1500);
});
test("month views use calendar boundaries and clamp month ends correctly", () => {
  for (const [date, expected] of [["2026-03-31T08:00:00Z", "2026-02-28T08:00:00Z"],
    ["2028-03-31T08:00:00Z", "2028-02-29T08:00:00Z"]]) {
    assert.equal(api.chartRangeBounds("1M", Date.parse(date) / 1000).from, Date.parse(expected) / 1000);
  }
  assert.equal(api.chartRangeBounds("6M", now).from, Date.parse("2026-05-29T08:00:00Z") / 1000);
});
test("visible graph range changes without modifying candle timestamps or interval", () => {
  const times = Array.from({ length: 241 }, (_, index) => now - (240 - index) * 3600);
  assert.deepEqual(plain(api.visibleChartRange(times, "1D", now)), { from: now - 86400, to: now });
  assert.deepEqual(plain(api.visibleChartRange(times, "1W", now)), { from: now - 604800, to: now });
  assert.equal(times.length, 241);
  assert.equal(api.visibleChartRange([], "1D", now), null);
  assert.equal(api.visibleChartRange([now], "1D", now), null);
  assert.equal(api.visibleChartRange(times, "All", now), null);
});
test("live price updates the active candle instead of pinning it to stale history", () => {
  const now = Date.parse("2026-12-01T04:00:00Z") / 1000;
  const stale = [
    { time: now - 86400 * 30, open: 0.39, high: 0.42, low: 0.37, close: 0.4, volume: 12 },
  ];
  const withLive = api.mergeLivePriceCandle(stale, 0.1797, "1d", now);
  assert.equal(withLive.length, 2);
  assert.equal(withLive[0].close, 0.4);
  assert.deepEqual(plain(withLive[1]), {
    ...stale[0],
    time: Math.floor(now / 86400) * 86400,
    open: 0.1797,
    high: 0.1797,
    low: 0.1797,
    close: 0.1797,
    volume: 0,
  });
});
test("live price adjusts the current candle while preserving its execution range and volume", () => {
  const now = Date.parse("2026-12-01T04:00:00Z") / 1000;
  const current = [{ time: Math.floor(now / 3600) * 3600, open: 0.2, high: 0.22, low: 0.18, close: 0.21, volume: 8 }];
  const withLive = api.mergeLivePriceCandle(current, 0.1797, "1h", now);
  assert.equal(withLive.length, 1);
  assert.equal(withLive[0].close, 0.1797);
  assert.equal(withLive[0].high, 0.22);
  assert.equal(withLive[0].low, 0.1797);
  assert.equal(withLive[0].volume, 8);
});
test("charts no longer render history notices as warnings", async () => {
  const chart = await readFile(new URL("../src/components/trading/Chart.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(chart, /Only available candles are shown|History limit:|chartHistoryNotice/);
});
test("every mobile trade pair passes its live ticker percentage to the chart and picker", async () => {
  const mobileTrade = await readFile(new URL("../src/pages/mobile/MobileTrade.tsx", import.meta.url), "utf8");
  const marketPicker = await readFile(new URL("../src/components/mobile/MobileMarketSelector.tsx", import.meta.url), "utf8");
  assert.match(mobileTrade, /liveChangePercent=\{change\}/);
  assert.match(mobileTrade, /ticker\?\.priceChangePercent \?\? ticker\?\.priceChangePercent24h/);
  assert.match(marketPicker, /queryKey: \["ticker", tickerSymbol\]/);
  assert.match(marketPicker, /Number\(selectedTicker\.priceChangePercent \?\? selectedTicker\.priceChangePercent24h\)/);
  assert.match(marketPicker, /visibleTickerSymbols[\s\S]*?tickerCandidates = visibleTickerSymbols/);
  assert.match(marketPicker, /data-market-symbol=\{m\.symbol\}/);
  assert.match(marketPicker, /changeStatus === "loading"/);
  assert.match(marketPicker, /changeStatus !== "live"[\s\S]*?"—"/);
});
test("the shared buttons dispatch candle and graph-range choices independently", async () => {
  const controls = {};
  const component = await readFile(new URL("../src/components/trading/ChartTimeControls.tsx", import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(component, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports: controls, require(name) {
    return name === "@/lib/chartTimeframes" ? api : require(name);
  } });
  const state = { interval: "1h", range: "1D" };
  const candles = controls.ChartTimeControls({ kind: "candles", value: state.interval, onChange: value => { state.interval = value; } });
  const view = controls.ChartTimeControls({ kind: "range", value: state.range, onChange: value => { state.range = value; } });
  const buttons = element => element.props.children.flat().filter(child => child?.type === "button");
  buttons(view).find(button => button.props["data-testid"] === "chart-range-6M").props.onClick();
  assert.deepEqual(state, { interval: "1h", range: "6M" });
  buttons(candles).find(button => button.props["data-testid"] === "candle-interval-1d").props.onClick();
  assert.deepEqual(state, { interval: "1d", range: "6M" });
  assert.ok(!buttons(candles).some(button => button.props.children === "1Y"));
  assert.ok(buttons(candles).find(button => button.props.children === "1m"));
  assert.ok(buttons(candles).find(button => button.props.children === "1M"));
});
test("both mobile and desktop persist a separate range and disable automatic candle-size changes", async () => {
  const mobile = await readFile(new URL("../src/pages/mobile/MobileTrade.tsx", import.meta.url), "utf8");
  const desktop = await readFile(new URL("../src/pages/Spot.tsx", import.meta.url), "utf8");
  for (const page of [mobile, desktop]) {
    assert.match(page, /range=\{chartRange\}/);
    assert.match(page, /onRangeChange=\{setChartRange\}/);
    assert.match(page, /disableAutoInterval=\{true\}/);
    assert.match(page, /chartFetchPlan\(/);
    assert.match(page, /localStorage.setItem\("orahdex-(?:spot|mobile)-range", chartRange\)/);
  }
  assert.doesNotMatch(mobile, /MOBILE_RANGE_PRESET_MAP/);
});
test("market summary stays above the adjacent candle and view controls on both layouts", async () => {
  const chart = await readFile(new URL("../src/components/trading/Chart.tsx", import.meta.url), "utf8");
  const mobile = await readFile(new URL("../src/pages/mobile/MobileTrade.tsx", import.meta.url), "utf8");
  const summary = chart.indexOf('data-testid="chart-market-summary"');
  const candles = chart.indexOf("{candleControls ??");
  const view = chart.indexOf('<ChartTimeControls kind="range"');
  assert.ok(summary >= 0 && summary < candles && candles < view);
  const chartStart = mobile.indexOf("<Chart\n");
  const mobileCandles = mobile.indexOf('<ChartTimeControls kind="candles"');
  assert.ok(chartStart >= 0 && mobileCandles > chartStart);
  assert.match(mobile.slice(chartStart, mobileCandles), /candleControls=\{/);
  assert.equal((mobile.match(/<ChartTimeControls kind="candles"/g) ?? []).length, 1);
});
