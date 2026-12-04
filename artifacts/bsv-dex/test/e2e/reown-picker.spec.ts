import { expect, test } from "@playwright/test";

const modules = {
  appPath: "/src/lib/reown-appkit.ts",
  controllerPath: "/node_modules/.vite/deps/@reown_appkit-controllers.js",
};

for (const width of [1280, 390]) {
  test.describe(`MOCK Reown session recovery ${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test("confirmed inactive-session recovery restores an enabled fresh picker", async ({ page }) => {
      await page.route("**/api/**", route =>
        route.fulfill({ status: 200, json: { assets: [], routes: [] } }));
      await page.route("**/api.web3modal.org/**", route =>
        route.fulfill({
          status: 200,
          json: {
            data: [], count: 0, features: [], isAnalyticsEnabled: false,
            planLimits: { tier: "starter", isAboveMauLimit: false, isAboveRpcLimit: false },
          },
        }));
      await page.goto("/test/e2e/pair-routes.html");
      page.once("dialog", dialog => dialog.accept());
      const opened = await page.evaluate(async ({ appPath, controllerPath }) => {
        const app = await import(appPath);
        const { ConnectionController } = await import(controllerPath);
        if (!ConnectionController._getClient()) throw new Error("SDK fixture client was not initialized");
        // SDK state only: no provider, private key, signature, funds or broadcast.
        ConnectionController.setConnections([{
          connectorId: "walletConnect",
          accounts: [{ address: "0x1111111111111111111111111111111111111111", type: "eoa" }],
        }], "eip155");
        return app.openReownModal("eip155");
      }, modules);
      expect(opened).toBe(true);
      await expect.poll(() => page.evaluate(async ({ controllerPath }) => {
        const { ConnectionController } = await import(controllerPath);
        return ConnectionController.hasAnyConnection("walletConnect");
      }, modules)).toBe(false);
      await expect(page.locator("w3m-connect-view")).toBeVisible();
      await expect(page.getByTestId("all-wallets")).toBeEnabled();
      await expect(page.getByTestId("all-wallets")).not.toHaveAttribute("disabled", "");
    });
  });
}
