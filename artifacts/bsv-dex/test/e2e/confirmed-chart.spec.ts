import { expect, test } from "@playwright/test";

for (const mode of ["internal", "external"]) {
  test(`${mode} chart preserves a confirmed 0.0000005 fill and labels reference fallback`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    if (mode === "external") await page.setViewportSize({ width: 402, height: 874 });
    let source = "orahdex-confirmed-fills";
    let empty = false;
    let olderFill = false;
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/candles")) {
        const age = olderFill ? 8 * 24 * 3600 : 3600;
        const time = Math.floor(Date.now() / 3600000) * 3600 - age;
        const price = source === "orahdex-confirmed-fills" ? 0.0000005 : 0.00000167;
        return route.fulfill({
          headers: { "X-Candle-Source": source },
          json: empty ? [] : [{ time, open: price, high: price, low: price, close: price, volume: 375 }],
        });
      }
      // Deliberately conflicting reference price: it must never replace a fill.
      if (path.endsWith("/ticker")) return route.fulfill({ json: {
        lastPrice: 0.00000167, priceSource: "online-reference",
      } });
      return route.fulfill({ json: {} });
    });
    const url = `/test/e2e/confirmed-chart.html?mode=${mode}`;
    await page.goto(url);
    const summary = page.getByTestId("chart-market-summary");
    await expect(summary).toHaveAttribute("data-price-source", "orahdex-confirmed-fills");
    await expect(summary).toHaveAttribute("data-last-candle-close", "5e-7");
    await expect(summary).toHaveAttribute("data-candle-count", "1");
    await expect(page.getByTestId("text-chart-data-source")).toHaveText("OrahDEX confirmed fills");
    empty = true;
    olderFill = true;
    if (mode === "external") await page.getByRole("button", { name: "Refresh fixture" }).click();
    else await page.reload();
    await expect(summary).toHaveAttribute("data-candle-count", "0");
    await expect(summary).toHaveAttribute("data-last-candle-close", "");
    await expect(page.getByText("No confirmed fills are in this 1D view for A8/ETH.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Show 1M confirmed fills" })).toBeVisible();
    empty = false;
    await page.getByRole("button", { name: "Show 1M confirmed fills" }).click();
    if (mode === "external") {
      await page.waitForFunction(() => document.querySelector('[data-testid="chart-market-summary"]')?.getAttribute("data-candle-count") === "1");
    }
    await expect(summary).toHaveAttribute("data-candle-count", "1");
    await expect(summary).toHaveAttribute("data-last-candle-close", "5e-7");
    source = "online-reference:fixture";
    if (mode === "external") await page.getByRole("button", { name: "Refresh fixture" }).click();
    else await page.reload();
    await expect(summary).toHaveAttribute("data-price-source", "online-reference");
    await expect(summary).toHaveAttribute("data-last-candle-close", "0.00000167");
    await expect(page.getByTestId("text-chart-data-source")).toHaveText("Online reference");
    expect(pageErrors).toEqual([]);
  });
}

test("mixed A8/ETH history keeps confirmed fills in their historical buckets", async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 874 });
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/candles")) {
      const now = Math.floor(Date.now() / 3600000) * 3600;
      return route.fulfill({
        headers: { "X-Candle-Source": "online-reference:fixture+orahdex-confirmed-fills" },
        json: [
          { time: now - 8 * 24 * 3600, open: 0.0000005, high: 0.0000005,
            low: 0.0000005, close: 0.0000005, volume: 375 },
          { time: now, open: 0.00000167, high: 0.0000018, low: 0.0000016,
            close: 0.0000017, volume: 0 },
        ],
      });
    }
    if (path.endsWith("/ticker")) return route.fulfill({ json: {
      lastPrice: 0.0000005, priceSource: "orahdex-confirmed-fills",
    } });
    return route.fulfill({ json: {} });
  });
  await page.goto("/test/e2e/confirmed-chart.html?mode=mixed");
  const summary = page.getByTestId("chart-market-summary");
  await expect(summary).toHaveAttribute("data-candle-count", "2");
  await expect(summary).toHaveAttribute("data-last-candle-close", "0.0000017");
  await expect(page.getByTestId("text-chart-data-source")).toHaveText("Reference + fills");
  expect(pageErrors).toEqual([]);
});

test("reference history is not pinned to a stale confirmed fill price", async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 874 });
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/candles")) {
      const time = Math.floor(Date.now() / 3600000) * 3600;
      return route.fulfill({
        headers: { "X-Candle-Source": "online-reference:cross-reference" },
        json: [{ time, open: 0.0000016, high: 0.0000018, low: 0.0000015,
          close: 0.0000017, volume: 0 }],
      });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto("/test/e2e/confirmed-chart.html?mode=reference");
  const summary = page.getByTestId("chart-market-summary");
  await expect(summary).toHaveAttribute("data-candle-count", "1");
  await expect(summary).toHaveAttribute("data-last-candle-close", "0.0000017");
  await expect(page.getByTestId("text-chart-data-source")).toHaveText("Reference candles");
});
