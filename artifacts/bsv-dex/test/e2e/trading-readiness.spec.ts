import { expect, test, type Page } from "@playwright/test";

const wallet = "0x1111111111111111111111111111111111111111";
const escrow = "0x2222222222222222222222222222222222222222";
const token = "0x3333333333333333333333333333333333333333";
const readyFlags = {
  matcherEnabled: true,
  escrowEnabled: true,
  relayerGasReady: true,
  mainnetRpcVerified: true,
  escrowInterfaceVerified: true,
};

function readiness(flags: typeof readyFlags) {
  const assets = [
    { symbol: "A8", address: token, decimals: 18 },
    { symbol: "ETH", address: null, decimals: 18 },
  ];
  return {
    symbol: "A8/ETH",
    pairIdentity: {
      state: "verified",
      canonicalNetwork: { family: "evm", chainId: 1, name: "Ethereum" },
      assets,
      reason: "Verified test fixture",
    },
    spotPilot: { allowed: true, code: null, error: null },
    activation: flags,
    routes: {
      ethereumWalletOrderbook: {
        available: true,
        routeAvailable: true,
        pilotEligible: true,
        walletEligible: true,
        placeability: {
          state: "eligible", code: null,
          reason: "Eligible subject to preflight.", orderSizeChecked: false,
        },
        walletCompatible: true,
        reason: "",
        checks: {
          activePricedPair: true,
          canonicalTokenContractsAndDecimals: true,
          matcherEnabled: true,
          escrowEnabled: true,
          relayerGasReady: true,
          mainnetRpcVerified: true,
          escrowInterfaceVerified: true,
        },
        canPlaceLimit: true,
        immediateLiquidity: false,
        immediateLiquidityNote: "No live liquidity is simulated.",
        feeBps: 10,
        assets,
      },
      walletToWalletOrderbook: {
        available: true,
        routeAvailable: true,
        route: "wallet-escrow",
        chainId: 1,
        feeBps: 10,
        reason: "",
      },
      orderbook: { state: "empty", eligibleOrderCount: 0, note: "No test liquidity." },
    },
    networkCoverage: { evm: [], nonEvm: [] },
  };
}

async function installMocks(
  page: Page,
  options: {
    flags?: typeof readyFlags;
    chainId?: number;
    lowGas?: boolean;
    openOrder?: boolean;
  } = {},
) {
  const rpcMethods: string[] = [];
  await page.addInitScript(({ chainId, address, lowGas }) => {
    const target = window as typeof window & {
      ethereum?: { request: (args: { method: string; params?: unknown[] }) => Promise<unknown>; on: () => void; removeListener: () => void };
      __walletForbiddenMethods?: string[];
    };
    target.__walletForbiddenMethods = [];
    target.ethereum = {
      request: async ({ method, params }) => {
        if (["eth_accounts", "eth_chainId", "eth_requestAccounts"].includes(method)) {
          return method === "eth_chainId" ? `0x${chainId.toString(16)}` : [address];
        }
        if (method === "personal_sign") return `0x${"11".repeat(65)}`;
        const callData = String((params?.[0] as { data?: string } | undefined)?.data ?? "").toLowerCase();
        if (method === "eth_getBalance") return lowGas ? "0x5af3107a4000" : "0xde0b6b3a7640000";
        if (method === "eth_call") {
          if (callData.startsWith("0xdd62ed3e")) return `0x${"0".repeat(64)}`;
          if (callData.startsWith("0x70a08231")) return `0x${(1000n * 10n ** 18n).toString(16).padStart(64, "0")}`;
          if (callData.startsWith("0x313ce567")) return `0x${18n.toString(16).padStart(64, "0")}`;
          return `0x${"0".repeat(64)}`;
        }
        if (method === "eth_estimateGas") return "0x1d4c0";
        if (method === "eth_gasPrice") return "0x77359400";
        if (method === "eth_maxPriorityFeePerGas") return "0x59682f00";
        if (method === "eth_blockNumber") return "0x1";
        if (method === "eth_getTransactionCount") return "0x0";
        if (/^(eth_sendTransaction|eth_sendRawTransaction|eth_signTransaction|eth_signTypedData.*|wallet_switchEthereumChain)$/i.test(method)) {
          target.__walletForbiddenMethods?.push(method);
        }
        throw new Error(`Blocked wallet method in integration test: ${method}`);
      },
      on: () => undefined,
      removeListener: () => undefined,
    };
  }, { chainId: options.chainId ?? 1, address: wallet, lowGas: options.lowGas ?? false });

  await page.route("**/*", async (route) => {
    const origin = new URL(route.request().url()).origin;
    if (origin !== "http://127.0.0.1:4179") return route.abort();
    return route.fallback();
  });
  await page.route("**/api/trading/readiness?**", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(readiness(options.flags ?? readyFlags)),
    });
  });
  await page.route("**/api/account/read-challenge?**", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        message: "OrahDEX test-only account read challenge",
        bundleId: "test-read-bundle",
        nonces: ["0.test-read-nonce", "1.test-read-nonce", "2.test-read-nonce"],
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      }),
    });
  });
  await page.route("**/api/orders/evm-settlement/config", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        available: true,
        chainId: 1,
        address: escrow,
        supportedPairs: ["A8/ETH"],
        feeBps: 10,
      }),
    });
  });
  await page.route("**/api/markets/**/ticker", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        lastPrice: "0.00000184",
        price: "0.00000184",
        high24h: "0.000002",
        low24h: "0.0000015",
        volume24h: "1000",
      }),
    });
  });
  await page.route("**/api/orders?**", async (route) => {
    const rows = options.openOrder
      ? [{
          id: "readiness-open-order",
          symbol: "A8/ETH",
          status: "open",
          side: "sell",
          type: "limit",
          price: "0.00000184",
          quantity: "2",
          remainingQuantity: "2",
          filledQuantity: "0",
          walletAddress: wallet,
          fundingRef: "test-order",
        }]
      : [];
    await route.fulfill({
      contentType: "application/json",
      headers: {
        "X-Orders-Total": String(rows.length),
        "X-Orders-Active": String(rows.length),
        "X-Orders-Selected-Pair": String(rows.length),
      },
      body: JSON.stringify(rows),
    });
  });
  await page.route("**/api/rpc/**", async (route) => {
    const rpcChainId = Number(new URL(route.request().url()).pathname.split("/").at(-1)) || 1;
    const requestBody = route.request().postDataJSON() as
      | { id?: number; method?: string; params?: unknown[] }
      | Array<{ id?: number; method?: string; params?: unknown[] }>;
    const requests = Array.isArray(requestBody) ? requestBody : [requestBody];
    const replies = requests.map((request) => {
      const method = request.method ?? "";
      rpcMethods.push(method);
      const callData = String((request.params?.[0] as { data?: string } | undefined)?.data ?? "").toLowerCase();
      let result: unknown = "0x";
      if (method === "eth_chainId") result = `0x${rpcChainId.toString(16)}`;
      else if (method === "net_version") result = String(rpcChainId);
      else if (method === "eth_getBalance") {
        result = options.lowGas ? "0x5af3107a4000" : "0xde0b6b3a7640000";
      } else if (method === "eth_call") {
        if (callData.startsWith("0xdd62ed3e")) result = `0x${"0".repeat(64)}`;
        else if (callData.startsWith("0x70a08231")) {
          result = `0x${(1000n * 10n ** 18n).toString(16).padStart(64, "0")}`;
        } else if (callData.startsWith("0x313ce567")) {
          result = `0x${18n.toString(16).padStart(64, "0")}`;
        } else result = `0x${"0".repeat(64)}`;
      } else if (method === "eth_estimateGas") result = "0x1d4c0";
      else if (method === "eth_gasPrice") result = "0x77359400";
      else if (method === "eth_maxPriorityFeePerGas") result = "0x59682f00";
      else if (method === "eth_getTransactionCount") result = "0x0";
      else if (method === "eth_getCode") result = "0x60016000";
      else if (method === "eth_getBlockByNumber") {
        result = {
          number: "0x1",
          hash: `0x${"1".repeat(64)}`,
          parentHash: `0x${"2".repeat(64)}`,
          nonce: "0x0000000000000000",
          sha3Uncles: `0x${"3".repeat(64)}`,
          logsBloom: `0x${"0".repeat(512)}`,
          transactionsRoot: `0x${"4".repeat(64)}`,
          stateRoot: `0x${"5".repeat(64)}`,
          receiptsRoot: `0x${"6".repeat(64)}`,
          miner: "0x0000000000000000000000000000000000000000",
          difficulty: "0x0",
          totalDifficulty: "0x0",
          extraData: "0x",
          size: "0x1",
          gasLimit: "0x1c9c380",
          gasUsed: "0x5208",
          timestamp: "0x65000000",
          transactions: [],
          uncles: [],
          baseFeePerGas: "0x3b9aca00",
        };
      } else if (method === "eth_feeHistory") {
        result = {
          oldestBlock: "0x1",
          baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"],
          gasUsedRatio: [0.5],
          reward: [["0x59682f00"]],
        };
      } else if (["eth_sendTransaction", "eth_sendRawTransaction"].includes(method)) {
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32000, message: "Transaction broadcasting is blocked in this test." },
        };
      }
      return { jsonrpc: "2.0", id: request.id, result };
    });
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(Array.isArray(requestBody) ? replies : replies[0]),
    });
  });
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (
      pathname.endsWith("/trading/readiness") ||
      pathname.endsWith("/account/read-challenge") ||
      pathname.endsWith("/orders/evm-settlement/config") ||
      pathname.endsWith("/orders") ||
      pathname.includes("/rpc/") ||
      pathname.endsWith("/ticker")
    ) {
      return route.fallback();
    }
    await route.fulfill({ contentType: "application/json", body: "{}" });
  });
  return {
    rpcMethods,
    async expectNoTransactionSigning() {
      await expect.poll(async () => page.evaluate(() =>
        (window as typeof window & { __walletForbiddenMethods?: string[] }).__walletForbiddenMethods ?? [],
      )).toEqual([]);
      expect(rpcMethods).not.toContain("eth_sendTransaction");
      expect(rpcMethods).not.toContain("eth_sendRawTransaction");
    },
  };
}

async function openMobileSellForm(page: Page) {
  await page.getByTestId("action-sell").click();
  await expect(page.getByTestId("order-form-sheet")).toBeVisible();
  await page.getByTestId("trade-amount-input").fill("1");
}

for (const view of ["mobile", "desktop"]) {
  test(`${view} explains relayer gas pause and restores available trading only after readiness recovers`, async ({ page }) => {
    if (view === "mobile") await page.setViewportSize({ width: 402, height: 874 });
    const mocks = await installMocks(page);
    let recovered = false;
    await page.route("**/api/trading/readiness?**", async route => {
      const snapshot = readiness({ ...readyFlags, relayerGasReady: recovered });
      await route.fulfill({ json: {
        ...snapshot,
        activation: { ...snapshot.activation, relayerStatus: recovered ? "ready" : "insufficient_gas" },
      } });
    });
    await page.goto(`/test/e2e/fixture.html?view=${view}`, { waitUntil: "domcontentloaded" });
    if (view === "mobile") await openMobileSellForm(page);
    else {
      await page.getByTestId("order-side-sell").click();
      await page.getByTestId("order-amount-input").fill("1");
    }
    const submit = page.getByTestId(view === "mobile" ? "mobile-order-submit" : "order-submit-btn");
    const max = page.getByTestId(view === "mobile" ? "trade-amount-max" : "order-amount-max");
    await expect(page.getByText(/Wallet [Bb]alance · [Tt]rading [Pp]aused/)).toBeVisible();
    await expect(page.getByText(/settlement relayer needs more Ethereum gas reserve/).first()).toBeVisible();
    await expect(submit).toBeDisabled();
    await expect(max).toBeDisabled();
    recovered = true;
    await expect(max).toBeEnabled({ timeout: 15_000 });
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    await expect(page.getByText(/Wallet [Bb]alance · [Tt]rading [Pp]aused/)).toHaveCount(0);
    await mocks.expectNoTransactionSigning();
  });
}

test.describe("desktop Trade order form", () => {
  test("ready route and sufficient ETH enable Sell while MIN and MAX stay available", async ({ page }) => {
    const mocks = await installMocks(page);
    await page.goto("/test/e2e/fixture.html?view=desktop", { waitUntil: "domcontentloaded" });
    await page.getByTestId("order-side-sell").click();
    await page.getByTestId("order-amount-input").fill("1");
    await expect(page.getByText(/Wallet Balance/)).toBeVisible();
    await expect(page.getByTestId("order-amount-min")).toBeEnabled({ timeout: 5_000 });
    await expect(page.getByTestId("order-amount-25")).toBeEnabled();
    await expect(page.getByTestId("order-amount-50")).toBeEnabled();
    await expect(page.getByTestId("order-amount-75")).toBeEnabled();
    await expect(page.getByTestId("order-amount-max")).toBeEnabled({ timeout: 5_000 });
    await expect(page.getByTestId("order-submit-btn")).toBeEnabled({ timeout: 5_000 });
    await page.getByTestId("order-side-buy").click();
    await expect(page.getByTestId("order-submit-btn")).toBeEnabled({ timeout: 5_000 });
    await mocks.expectNoTransactionSigning();
  });

  for (const flag of Object.keys(readyFlags) as (keyof typeof readyFlags)[]) {
    test(`blocks new Sell when ${flag} is false`, async ({ page }) => {
      const flags = { ...readyFlags, [flag]: false };
      const mocks = await installMocks(page, { flags });
      await page.goto("/test/e2e/fixture.html?view=desktop", { waitUntil: "domcontentloaded" });
      await page.getByTestId("order-side-sell").click();
      await expect(page.getByTestId("status-wallet-orderbook-unavailable")).toBeVisible({ timeout: 5_000 });
      await expect(page.getByText(flag === "relayerGasReady" ? /Trading Paused/ : /View Only/)).toBeVisible({ timeout: 5_000 });
      await expect(page.getByTestId("order-submit-btn")).toBeDisabled({ timeout: 5_000 });
      await mocks.expectNoTransactionSigning();
    });
  }

  test("blocks the route on a non-mainnet wallet", async ({ page }) => {
    const mocks = await installMocks(page, { chainId: 56 });
    await page.goto("/test/e2e/fixture.html?view=desktop&chain=56", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("status-ethereum-wallet-wrong-chain")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("order-submit-btn")).toBeDisabled({ timeout: 5_000 });
    await mocks.expectNoTransactionSigning();
  });

  test("low ETH disables Sell with the exact warning but leaves MIN/MAX enabled", async ({ page }) => {
    const mocks = await installMocks(page, { lowGas: true });
    await page.goto("/test/e2e/fixture.html?view=desktop", { waitUntil: "domcontentloaded" });
    await page.getByTestId("order-side-sell").click();
    await page.getByTestId("order-amount-input").fill("1");
    await expect(page.getByText(
      "Insufficient ETH in your connected wallet to pay Ethereum Mainnet gas for token approval and escrow deposit.",
    )).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("order-amount-min")).toBeEnabled();
    await expect(page.getByTestId("order-amount-25")).toBeEnabled();
    await expect(page.getByTestId("order-amount-50")).toBeEnabled();
    await expect(page.getByTestId("order-amount-75")).toBeEnabled();
    await expect(page.getByTestId("order-amount-max")).toBeEnabled();
    await expect(page.getByTestId("order-submit-btn")).toBeDisabled();
    await mocks.expectNoTransactionSigning();
  });
});

test.describe("mobile Trade order form", () => {
  test.use({ viewport: { width: 402, height: 874 } });

  test("opens Buy and Sell panels while Reown session verification blocks submission", async ({ page }) => {
    const mocks = await installMocks(page);
    await page.goto("/test/e2e/fixture.html?view=mobile&reown=1", { waitUntil: "domcontentloaded" });

    await page.getByTestId("action-buy").click();
    await expect(page.getByTestId("order-form-sheet")).toBeVisible();
    await expect(page.getByTestId("status-pair-network")).toBeVisible({ timeout: 5_000 });
    await page.getByTestId("trade-amount-input").fill("1");
    await expect(page.getByTestId("mobile-order-submit")).toBeDisabled();

    await page.getByTestId("close-order-form").click();
    await page.getByTestId("action-sell").click();
    await expect(page.getByTestId("order-form-sheet")).toBeVisible();
    await expect(page.getByTestId("status-pair-network")).toBeVisible({ timeout: 5_000 });
    await page.getByTestId("trade-amount-input").fill("1");
    await expect(page.getByTestId("mobile-order-submit")).toBeDisabled();
    await mocks.expectNoTransactionSigning();
  });

  test("ready route enables wallet balance, amount shortcuts, and Sell", async ({ page }) => {
    const mocks = await installMocks(page);
    await page.goto("/test/e2e/fixture.html?view=mobile", { waitUntil: "domcontentloaded" });
    await openMobileSellForm(page);
    await expect(page.getByText(/Wallet available/)).toBeVisible();
    await expect(page.getByTestId("trade-amount-min")).toBeEnabled({ timeout: 5_000 });
    await expect(page.getByTestId("trade-amount-percent-25")).toBeEnabled();
    await expect(page.getByTestId("trade-amount-percent-50")).toBeEnabled();
    await expect(page.getByTestId("trade-amount-percent-75")).toBeEnabled();
    await expect(page.getByTestId("trade-amount-max")).toBeEnabled({ timeout: 5_000 });
    await expect(page.getByTestId("mobile-order-submit")).toBeEnabled({ timeout: 5_000 });
    await page.getByTestId("close-order-form").click();
    await page.getByTestId("action-buy").click();
    await expect(page.getByTestId("order-form-sheet")).toBeVisible();
    await page.getByTestId("trade-amount-input").fill("1");
    await expect(page.getByTestId("mobile-order-submit")).toBeEnabled({ timeout: 5_000 });
    await mocks.expectNoTransactionSigning();
  });

  test("low ETH disables a new Sell but preserves open-order cancellation", async ({ page }) => {
    const mocks = await installMocks(page, { lowGas: true, openOrder: true });
    await page.goto("/test/e2e/fixture.html?view=mobile", { waitUntil: "domcontentloaded" });
    await openMobileSellForm(page);
    await expect(page.getByTestId("status-erc20-sell-gas")).toContainText(
      "Insufficient ETH in your connected wallet to pay Ethereum Mainnet gas for token approval and escrow deposit.",
      { timeout: 5_000 },
    );
    await expect(page.getByTestId("mobile-order-submit")).toBeDisabled();
    await expect(page.getByTestId("trade-amount-min")).toBeEnabled();
    await expect(page.getByTestId("trade-amount-percent-25")).toBeEnabled();
    await expect(page.getByTestId("trade-amount-percent-50")).toBeEnabled();
    await expect(page.getByTestId("trade-amount-percent-75")).toBeEnabled();
    await expect(page.getByTestId("trade-amount-max")).toBeEnabled();
    await page.getByTestId("close-order-form").click();
    await page.getByRole("button", { name: /My Orders/ }).click();
    await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled({ timeout: 5_000 });
    await mocks.expectNoTransactionSigning();
  });

  for (const flag of Object.keys(readyFlags) as (keyof typeof readyFlags)[]) {
    test(`readiness blocker ${flag} disables new orders and preserves view-only balance`, async ({ page }) => {
      const mocks = await installMocks(page, {
        flags: { ...readyFlags, [flag]: false },
        openOrder: flag === "matcherEnabled",
      });
      await page.goto("/test/e2e/fixture.html?view=mobile", { waitUntil: "domcontentloaded" });
      await openMobileSellForm(page);
      await expect(page.getByTestId("status-wallet-orderbook-unavailable")).toBeVisible({ timeout: 5_000 });
      await expect(page.getByText(flag === "relayerGasReady"
        ? /Wallet balance · trading paused/i : /Wallet balance · view only/i)).toBeVisible({ timeout: 5_000 });
      await expect(page.getByTestId("mobile-order-submit")).toBeDisabled({ timeout: 5_000 });
      if (flag === "matcherEnabled") {
        await page.getByTestId("close-order-form").click();
        await page.getByRole("button", { name: /My Orders/ }).click();
        await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled({ timeout: 5_000 });
      }
      await mocks.expectNoTransactionSigning();
    });
  }

  test("a non-mainnet wallet cannot submit an Ethereum escrow order", async ({ page }) => {
    const mocks = await installMocks(page, { chainId: 56 });
    await page.goto("/test/e2e/fixture.html?view=mobile&chain=56", { waitUntil: "domcontentloaded" });
    await openMobileSellForm(page);
    await expect(page.getByTestId("status-ethereum-wallet-wrong-chain")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("mobile-order-submit")).toBeDisabled({ timeout: 5_000 });
    await mocks.expectNoTransactionSigning();
  });
});
