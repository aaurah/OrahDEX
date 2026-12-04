import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { createRequire } from "node:module";

const nodeRequire = createRequire(import.meta.url);
const quoteSafety = await loadTsModule("../src/lib/routeQuoteSafety.ts");

async function loadTsModule(relativePath, dependencies = {}) {
  const source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    process: { env: {} },
    fetch: globalThis.fetch,
    AbortSignal,
    URL,
    URLSearchParams,
    Date,
    BigInt,
    setTimeout(callback) {
      callback();
      return 1;
    },
    clearTimeout() {},
    require(name) {
      if (name === "./routeQuoteSafety.js") return quoteSafety;
      if (name in dependencies) return dependencies[name];
      return nodeRequire(name);
    },
  });
  return exports;
}

const liquidity = await loadTsModule("../src/lib/universalLiquidity.ts", {
  "./lePriceCache.js": {
    isLetsExchangeConfigured: () => false,
    leRequest: async () => ({ ok: false, status: 503, data: null }),
  },
});

test("MOCK: provider readiness awaits credential checks and never treats a Promise as authorization", async () => {
  for (const configured of [false, true]) {
    const isolated = await loadTsModule("../src/lib/universalLiquidity.ts", {
      "./lePriceCache.js": {
        isLetsExchangeConfigured: async () => configured,
        leRequest: async () => { throw Error("No provider request allowed in readiness test"); },
      },
    });
    const providers = await isolated.getUniversalProviderRegistry();
    const provider = providers.find(row => row.id === "letsexchange");
    assert.equal(provider.quoteStatus, configured ? "available" : "credential_required");
    assert.ok(providers.every(row => row.executionStatus === "disabled"));
  }
  const route = await readFile(new URL("../src/routes/universalLiquidity.ts", import.meta.url), "utf8");
  assert.match(route, /providers: await getUniversalProviderRegistry\(\)/);
});

test("MOCK: a missing async credential blocks LetsExchange quote requests", async () => {
  let requests = 0;
  const isolated = await loadTsModule("../src/lib/universalLiquidity.ts", {
    "./lePriceCache.js": {
      isLetsExchangeConfigured: async () => false,
      leRequest: async () => { requests++; throw Error("Unauthorized quote request"); },
    },
  });
  const btc = isolated.CANONICAL_ASSETS.find(asset => asset.symbol === "BTC");
  const eth = isolated.CANONICAL_ASSETS.find(asset => asset.symbol === "ETH");
  const depth = await isolated.getProviderQuoteDepth({
    fromAssetId: btc.id, toAssetId: eth.id, amountInAtomic: "100000000",
  }, async () => new Response("{}", { status: 503 }));
  assert.equal(requests, 0);
  assert.ok(depth.failures.some(row => row.providerId === "letsexchange" && /credential/i.test(row.reason)));
  assert.equal(depth.executionStatus, "disabled");
});

test("decimal conversion uses exact atomic units and rejects excess precision", () => {
  assert.equal(liquidity.decimalToAtomic("2", 8), "200000000");
  assert.equal(liquidity.decimalToAtomic("0.00000001", 8), "1");
  assert.equal(liquidity.atomicToDecimal("123456789", 8), "1.23456789");
  assert.throws(() => liquidity.decimalToAtomic("0.000000001", 8), /precision/);
  assert.throws(() => liquidity.decimalToAtomic("1e-8", 18));
  assert.throws(() => liquidity.decimalToAtomic("0", 18), /greater than zero/);
});

test("sample amounts stay integer and canonical identity requires an exact network", () => {
  assert.deepEqual(
    Array.from(liquidity.deriveQuoteSampleAmounts("200000000")),
    ["100000000", "200000000", "400000000"],
  );
  assert.throws(() => liquidity.deriveQuoteSampleAmounts("0"));
  assert.throws(() => liquidity.deriveQuoteSampleAmounts("9".repeat(78)), /78-digit/);
  assert.equal(liquidity.resolveCanonicalAsset("USDT", "ERC20").id,
    "eip155:1/erc20:0xdac17f958d2ee523a2206206994597c13d831ec7");
  assert.equal(liquidity.resolveCanonicalAsset("USDT", "TRC20").id,
    "tron:mainnet/trc20:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t");
  assert.equal(liquidity.resolveCanonicalAsset("USDT", "BSC").id,
    "eip155:56/erc20:0x55d398326f99059ff775485246999027b3197955");
  assert.equal(liquidity.resolveCanonicalAsset("USDC", "BASE").id,
    "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
  assert.equal(liquidity.resolveCanonicalAsset("ETH", "ARBITRUM").id,
    "eip155:42161/slip44:60");
  assert.equal(liquidity.resolveCanonicalAsset("USDC", "SOL").id,
    "solana:mainnet-beta/spl:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(liquidity.resolveCanonicalAsset("USDT", null), null);
});

test("provider minimum rounds up and maximum rounds down to whole chain units", () => {
  const minimum = liquidity.providerBoundToAtomic("1.000000001", 8, "min");
  const maximum = liquidity.providerBoundToAtomic("1.000000009", 8, "max");
  assert.equal(minimum.atomic, "100000001");
  assert.equal(minimum.adjusted, true);
  assert.equal(maximum.atomic, "100000000");
  assert.equal(maximum.adjusted, true);
});

test("ChangeNOW mock quote depth validates network assets, exact output, and provider minimum", async () => {
  const response = (data, status = 200) => ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(data),
  });
  const mockFetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/v1/assets/")) {
      const id = url.pathname.split("/").at(-1);
      const assetDetails = {
        "bsv.bsv": { asset: "bsv.bsv", decimals: 8, network: "bsv", ticker: "bsv" },
        "eth.eth": { asset: "eth.eth", decimals: 18, network: "eth", ticker: "eth" },
      };
      return response(assetDetails[id] ?? {}, assetDetails[id] ? 200 : 404);
    }
    if (url.pathname === "/v3/exchange/estimate") {
      const fromAmount = url.searchParams.get("fromAmount");
      const outputs = {
        "1": "0.00806358465549076",
        "2": "0.01612716931098152",
        "4": "0.03225433862196304",
      };
      return response({
        quote: {
          fromAmount,
          toAmount: outputs[fromAmount],
          minAmount: "1.5876080000000001",
          maxAmount: "500",
          provider: "third-party",
          quoteId: "mock-quote",
          validUntil: null,
        },
      });
    }
    return response({ error: "unexpected request" }, 404);
  };

  const from = liquidity.CANONICAL_ASSETS.find((asset) => asset.symbol === "BSV");
  const to = liquidity.CANONICAL_ASSETS.find((asset) => asset.symbol === "ETH");
  const result = await liquidity.getProviderQuoteDepth({
    fromAssetId: from.id,
    toAssetId: to.id,
    amountInAtomic: "200000000",
  }, mockFetch);

  assert.equal(result.executionStatus, "disabled");
  assert.equal(result.quotes.length, 2);
  assert.equal(JSON.stringify(result.quotes.map((quote) => quote.fromAmountAtomic)), JSON.stringify(["200000000", "400000000"]));
  assert.equal(result.quotes[0].toAmountAtomic, "16127169310981520");
  assert.equal(result.quotes[0].minAmountAtomic, "158760801");
  assert.equal(result.quotes[0].minBoundRoundedUp, true);
  assert.ok(result.failures.some((failure) =>
    failure.providerId === "changenow"
    && failure.sampleAmountAtomic === "100000000"
    && /below the provider's minimum/.test(failure.reason),
  ));
  assert.ok(result.failures.every((failure) => failure.providerId !== "changenow" || failure.sampleAmountAtomic));
});

test("settlement journal deduplicates an authorized intent and blocks retry after ambiguity", async () => {
  let verifiedMessage = "";
  const settlement = await loadTsModule("../src/lib/universalLiquiditySettlement.ts", {
    viem: {
      verifyMessage: async ({ message, signature }) => {
        verifiedMessage = message;
        return signature === `0x${"11".repeat(65)}`;
      },
    },
  });
  const account = { address: `0x${"22".repeat(20)}` };
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const quotePayload = {
    quoteId: "00000000-0000-4000-8000-000000000001",
    providerId: "changenow",
    fromAssetId: "bsv:mainnet/native",
    toAssetId: "eip155:1/slip44:60",
    fromAmountAtomic: "200000000",
    toAmountAtomic: "16127169310981520",
    executionReady: true,
  };
  const args = {
    idempotencyKey: "test-settlement-0001",
    quoteId: quotePayload.quoteId,
    providerId: quotePayload.providerId,
    walletAddress: account.address,
    recipientNetwork: "eip155:1",
    recipientAddress: "0x2222222222222222222222222222222222222222",
    refundNetwork: "bsv:mainnet",
    refundAddress: "1MockRefundAddressForTests",
  };
  const signature = `0x${"11".repeat(65)}`;

  const store = {
    quote: { quote_payload: quotePayload, expires_at: expiresAt },
    settlements: new Map(),
    events: [],
    inserts: 0,
  };
  const pool = {
    async connect() {
      return {
        async query(sql, params = []) {
          const normalized = sql.replace(/\s+/g, " ").trim();
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized)) return { rows: [] };
          if (normalized.startsWith("SELECT quote_payload")) return { rows: [store.quote] };
          if (normalized.startsWith("SELECT idempotency_key FROM universal_liquidity_settlements")) {
            return { rows: [...store.settlements.values()].filter(row => row.quote_id === params[0]) };
          }
          if (normalized.startsWith("INSERT INTO universal_liquidity_settlements")) {
            store.inserts += 1;
            if (!store.settlements.has(params[0])) {
              store.settlements.set(params[0], {
                idempotency_key: params[0],
                quote_id: params[1],
                provider_id: params[2],
                wallet_address: params[3],
                recipient_network: params[4],
                recipient_address: params[5],
                refund_network: params[6],
                refund_address: params[7],
                authorization_proof_hash: params[8],
                state: "authorized",
                version: 0,
              });
            }
            return { rows: [] };
          }
          if (normalized.startsWith("SELECT * FROM universal_liquidity_settlements")) {
            return { rows: [store.settlements.get(params[0])] };
          }
          if (normalized.startsWith("SELECT state, version")) {
            const row = store.settlements.get(params[0]);
            return { rows: row ? [{ state: row.state, version: row.version }] : [] };
          }
          if (normalized.startsWith("UPDATE universal_liquidity_settlements")) {
            const row = store.settlements.get(params[0]);
            if (!row || row.version !== params[6]) return { rows: [] };
            row.state = params[1];
            row.provider_order_id = params[2] ?? row.provider_order_id;
            row.deposit_tx_id = params[3] ?? row.deposit_tx_id;
            row.payout_tx_id = params[4] ?? row.payout_tx_id;
            row.refund_tx_id = params[5] ?? row.refund_tx_id;
            row.version += 1;
            return { rows: [{ ...row }] };
          }
          if (normalized.startsWith("INSERT INTO universal_liquidity_settlement_events")) {
            store.events.push(params);
            return { rows: [] };
          }
          throw new Error(`Unexpected SQL in test: ${normalized}`);
        },
        release() {},
      };
    },
  };

  const intent = await settlement.createSettlementIntent(pool, { ...args, signature });
  const duplicate = await settlement.createSettlementIntent(pool, { ...args, signature });
  assert.equal(intent.state, "authorized");
  assert.match(verifiedMessage, /fromAmountAtomic=200000000/);
  assert.match(verifiedMessage, /recipientAddress=0x2222/);
  assert.equal(duplicate.idempotency_key, intent.idempotency_key);
  assert.equal(store.settlements.size, 1);
  await assert.rejects(
    settlement.createSettlementIntent(pool, { ...args, idempotencyKey: "different-key-0002", signature }),
    /already reserved/,
  );
  await assert.rejects(
    settlement.createSettlementIntent(pool, { ...args, recipientNetwork: "eip155:56", signature }),
    /networks must match/,
  );

  await settlement.transitionSettlementIntent(pool, args.idempotencyKey, "provider_order_submitted");
  await settlement.transitionSettlementIntent(pool, args.idempotencyKey, "provider_commit_ambiguous");
  assert.equal(store.settlements.get(args.idempotencyKey).state, "commit_unknown");
  assert.equal(settlement.mayCreateProviderOrder("commit_unknown"), false);
  assert.equal(settlement.mayReconcileProviderOrder("commit_unknown"), true);
  await assert.rejects(
    settlement.transitionSettlementIntent(pool, args.idempotencyKey, "provider_order_submitted"),
    /Invalid settlement transition/,
  );
  assert.equal(store.events.length, 2);
});
