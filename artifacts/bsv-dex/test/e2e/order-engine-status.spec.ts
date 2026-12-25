import { test, expect } from "@playwright/test";

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
  test(`order engine uses real readiness and clears stale success at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    let mode = "ready";
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/order-engine/status")) {
        expect(route.request().method()).toBe("GET");
        expect(url.searchParams.get("symbol")).toBe("A8/ETH");
        expect(url.searchParams.get("walletChainId")).toBe("1");
        if (mode === "failure") return route.fulfill({ status: 503, json: { error: "Unavailable" } });
        return route.fulfill({ json: {
          symbol: "A8/ETH",
          spotPilot: { allowed: true, code: null, error: null },
          activation: { matcherEnabled: mode !== "disabled", escrowEnabled: true,
            mainnetRpcVerified: true, escrowInterfaceVerified: true, relayerGasReady: true },
          pairIdentity: { state: "verified", canonicalNetwork: { chainId: 1 } },
          routes: { ethereumWalletOrderbook: {
            available: true, routeAvailable: true, pilotEligible: true, walletEligible: null,
            placeability: { state: "wallet_required", code: "PILOT_WALLET_REQUIRED", reason: "Connect allowlisted wallet.", orderSizeChecked: false },
            canPlaceLimit: false, walletCompatible: true, immediateLiquidity: false,
            checks: Object.fromEntries(["ethereumMainnet", "sameChainCounterparty", "activePricedPair",
              "verifiedEscrowInterface", "canonicalTokenContractsAndDecimals", "confirmedWalletLock",
              "signedLimitPriceProtection", "boundedOnchainFee", "makerRefundAndRecovery"].map(key => [key, true])),
          } },
        } });
      }
      if (url.pathname.endsWith("/health")) return route.fulfill({ json: { status: "ok", uptime: 120, services: [] } });
      if (url.pathname.endsWith("/bsv-status")) return route.fulfill({ json: { online: true, blockHeight: 1 } });
      return route.fulfill({ json: { activeExchangePairs: 1, totalExchangePairs: 1 } });
    });
    await page.goto("/test/e2e/status-page.html");
    const row = page.getByTestId("status-order-engine");
    await expect(row.getByText("Ready", { exact: true })).toBeVisible();
    await expect(row.getByText(/No immediate customer liquidity/)).toBeVisible();
    mode = "disabled";
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(row.getByText("Disabled", { exact: true })).toBeVisible();
    await expect(row.getByText(/Order matching is disabled/)).toBeVisible();
    mode = "failure";
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(row.getByText("Unknown", { exact: true })).toBeVisible();
    await expect(row.getByText(/readiness unavailable/)).toBeVisible();
    mode = "ready";
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(row.getByText("Ready", { exact: true })).toBeVisible();
  });
  test(`Cloudflare order engine stays disabled independently at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    let unavailable = false;
    let otherVenueRead = false;
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/order-engine/status")) {
        if (unavailable) return route.fulfill({ status: 502, json: { error: "Worker unavailable" } });
        return route.fulfill({ json: {
          backend: "cloudflare-orderbook", chainId: 1, available: false, supportedPairs: [],
          reason: "Ethereum mainnet settlement has not been approved.",
        } });
      }
      if (path.endsWith("/trading/readiness")) otherVenueRead = true;
      if (path.endsWith("/health")) return route.fulfill({ json: { status: "ok", uptime: 120, services: [] } });
      if (path.endsWith("/bsv-status")) return route.fulfill({ json: { online: true, blockHeight: 1 } });
      return route.fulfill({ json: { activeExchangePairs: 1, totalExchangePairs: 1 } });
    });
    await page.goto("/test/e2e/status-page.html");
    const row = page.getByTestId("status-order-engine");
    await expect(row.getByText("Disabled", { exact: true })).toBeVisible();
    await expect(row.getByText(/Cloudflare A8\/ETH/)).toBeVisible();
    await expect(row.getByText(/mainnet settlement has not been approved/)).toBeVisible();
    unavailable = true;
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(row.getByText("Unknown", { exact: true })).toBeVisible();
    expect(otherVenueRead).toBe(false);
  });
}
