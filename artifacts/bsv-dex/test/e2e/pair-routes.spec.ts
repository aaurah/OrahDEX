import { test, expect, type Page } from "@playwright/test";

const token = `0x${"22".repeat(20)}`;
const assets = [
  { id: "eip155:1/slip44:60", chainRef: "eip155:1", symbol: "ETH", name: "Ether", decimals: 18 },
  { id: `eip155:1/erc20:${token}`, chainRef: "eip155:1", symbol: "A8", name: "Ancient8", decimals: 18 },
  { id: `eip155:56/erc20:${token}`, chainRef: "eip155:56", symbol: "A8", name: "Different token", decimals: 6 },
];
async function mock(page: Page, mismatch = false, market = false) {
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin !== "http://127.0.0.1:4179") return route.abort();
    return route.fallback();
  });
  await page.route("**/api/trading/routes/assets", route => route.fulfill({ json: { assets } }));
  await page.route("**/api/trading/routes", async route => {
    const input = route.request().postDataJSON();
    const eligible = input.toAssetId === assets[1].id;
    await route.fulfill({ json: {
      ...input, fromAssetId: mismatch ? "wrong-pair" : input.fromAssetId,
      checkedAt: new Date().toISOString(),
      transactionSent: false, orderCreated: false,
      routes: [
        { id: "ethereum-orderbook", kind: "funded-limit", eligible, href: "/trade/A8-ETH",
          reason: eligible ? "Verified mocked limit route; not real liquidity." : "Cross-chain settlement is not implemented." },
        { id: "lifi", kind: "cross-chain-market", eligible: false,
          reason: "Recipient-bound calldata and recovery are not verified." },
        ...(market ? [{
          id: "same-chain-amm", kind: "same-chain-market", eligible: true,
          reason: "Mocked direct AMM quote. No real pool or funds are used in this browser test.",
          quote: { adapter: "ethereum-v2-native", provider: "MOCK Uniswap V2",
            toAmountAtomic: "3000000", toAmountMinAtomic: "2985000" },
        }] : []),
      ],
    } });
  });
  await page.goto("/test/e2e/pair-routes.html");
  await expect(page.getByRole("button", { name: "Check routes", exact: true })).toBeEnabled();
}

for (const viewport of [{ width: 1280, height: 850 }, { width: 390, height: 844 }]) {
  test.describe(`MOCK route discovery ${viewport.width}px`, () => {
    test.use({ viewport });
    test("retains exact input and exposes only a verified funded-limit link", async ({ page }) => {
      await mock(page);
      await page.getByLabel("Source amount", { exact: true }).fill("1.000000000000000001");
      const request = page.waitForRequest("**/api/trading/routes");
      await page.getByRole("button", { name: "Check routes", exact: true }).click();
      expect((await request).postDataJSON().amountInAtomic).toBe("1000000000000000001");
      await expect(page.getByRole("link", { name: "Open funded limit-order market" })).toHaveAttribute("href", "/trade/A8-ETH");
      await expect(page.getByText("No transaction was sent.", { exact: false })).toBeVisible();
      await expect(page.getByText("Recipient-bound calldata and recovery are not verified.")).toBeVisible();
      await page.getByRole("combobox", { name: "Destination asset", exact: true }).selectOption(assets[2].id);
      await expect(page.getByRole("link", { name: "Open funded limit-order market" })).toHaveCount(0);
      await page.getByRole("button", { name: "Check routes", exact: true }).click();
      await expect(page.getByText("Cross-chain settlement is not implemented.")).toBeVisible();
      await expect(page.getByRole("link", { name: "Open funded limit-order market" })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
    test("rejects stale pair responses instead of showing the wrong market", async ({ page }) => {
      await mock(page, true);
      await page.getByRole("button", { name: "Check routes", exact: true }).click();
      await expect(page.getByRole("alert")).toHaveText("Route response does not match the selected pair and amount.");
      await expect(page.getByRole("link", { name: "Open funded limit-order market" })).toHaveCount(0);
    });
    test("shows a separate market-swap review action without submitting a transaction", async ({ page }) => {
      await mock(page, false, true);
      await page.getByRole("button", { name: "Check routes", exact: true }).click();
      await expect(page.getByRole("button", { name: "Review wallet-funded market swap", exact: true })).toBeEnabled();
      await expect(page.getByText("No transaction was sent.", { exact: false })).toBeVisible();
      await expect(page.getByText("Mocked direct AMM quote.", { exact: false })).toBeVisible();
    });
  });
}
