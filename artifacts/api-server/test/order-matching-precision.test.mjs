import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

async function loadModule(path, dependencies = {}) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports,
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}

const money = await loadModule("../src/lib/money.ts");
const { orderDecimal, orderPriceAllowsFill, planEvmOrderbookFill, remainingIocLockRaw } = await loadModule(
  "../src/lib/orderMatchingAmounts.ts", { "./money.js": money },
);
const { parseUnits, formatUnits } = money;
const scale = 10n ** 18n;
const price = parseUnits("0.00000105", 18);
const legacyQuantity = parseUnits("374.079999999999984084", 18);

function assertContractAccepts(fill, { maxBaseAmount, buyPrice, sellPrice }) {
  assert.ok(fill);
  assert.ok(fill.baseAmount > 0n && fill.baseAmount <= maxBaseAmount);
  assert.ok(fill.quoteAmount > 0n);
  // Independent mirror of the deployed contract's floor/ceil comparisons.
  const buyerMax = fill.baseAmount * buyPrice / scale;
  const product = fill.baseAmount * sellPrice;
  const sellerMin = product / scale + (product % scale ? 1n : 0n);
  assert.ok(fill.quoteAmount <= buyerMax, "never exceeds the buyer's limit");
  assert.ok(fill.quoteAmount >= sellerMin, "never violates the seller's limit");
}

test("preserves the reported 374.08 quantity without binary toFixed noise", () => {
  assert.equal(orderDecimal(374.08), "374.08");
  assert.equal(orderDecimal(374.08020941), "374.08020941");
  assert.equal(orderDecimal(0.00000105), "0.00000105");
  assert.equal(orderDecimal("000374.080000"), "374.08");
  assert.notEqual(parseUnits((374.08).toFixed(18), 18), parseUnits(orderDecimal(374.08), 18));
});

test("expands small numeric and scientific notation exactly", () => {
  assert.equal(orderDecimal(1e-18), "0.000000000000000001");
  assert.equal(orderDecimal("1.05e-6"), "0.00000105");
  assert.equal(orderDecimal("3.7408e2"), "374.08");
  assert.equal(orderDecimal("1e3"), "1000");
});

test("rejects invalid, zero, excessive precision and unbounded amounts", () => {
  for (const value of ["", "1foo", "-1", "0", "1e1000000", "1e-19", Infinity, NaN, "1e18"]) {
    assert.throws(() => orderDecimal(value), undefined, String(value));
  }
});

test("exact limit comparisons reject prices beyond either side's signed limit", () => {
  const buyLimit = parseUnits("0.123456789012345678", 18);
  const sellLimit = parseUnits("0.123456789012345678", 18);
  assert.equal(orderPriceAllowsFill("buy", buyLimit, buyLimit), true);
  assert.equal(orderPriceAllowsFill("buy", buyLimit, buyLimit + 1n), false);
  assert.equal(orderPriceAllowsFill("sell", sellLimit, sellLimit), true);
  assert.equal(orderPriceAllowsFill("sell", sellLimit, sellLimit - 1n), false);
  assert.equal(orderPriceAllowsFill("buy", 0n, buyLimit), false);
});

test("IOC reserve release subtracts filled quote for buys and filled base for sells", () => {
  assert.equal(remainingIocLockRaw({
    side: "buy", reservedRaw: 1_005n, filledBaseRaw: 7n, filledQuoteRaw: 700n,
  }), 305n);
  assert.equal(remainingIocLockRaw({
    side: "sell", reservedRaw: 10n, filledBaseRaw: 6n, filledQuoteRaw: 7n,
  }), 4n);
  assert.equal(remainingIocLockRaw({
    side: "buy", reservedRaw: 10n, filledBaseRaw: 1n, filledQuoteRaw: 11n,
  }), 0n);
});

test("new equal-price 374.08 A8 order fills exactly for 0.000392784 ETH", () => {
  const terms = {
    maxBaseAmount: parseUnits(orderDecimal(374.08), 18),
    buyPrice: price, sellPrice: price, makerPrice: price,
  };
  const fill = planEvmOrderbookFill(terms);
  assertContractAccepts(fill, terms);
  assert.equal(formatUnits(fill.baseAmount, 18), "374.08");
  assert.equal(formatUnits(fill.quoteAmount, 18), "0.000392784");
});

test("legacy noisy equal-price quantity is bounded to an executable partial fill", () => {
  const terms = { maxBaseAmount: legacyQuantity, buyPrice: price, sellPrice: price, makerPrice: price };
  const invalidQuote = (legacyQuantity * price + scale - 1n) / scale;
  assert.ok(invalidQuote > legacyQuantity * price / scale, "reproduces old PriceNotCrossed");
  const fill = planEvmOrderbookFill(terms);
  assertContractAccepts(fill, terms);
  assert.ok(fill.baseAmount < legacyQuantity);
  assert.ok(legacyQuantity - fill.baseAmount < 20_000_000n);
  assert.equal(legacyQuantity - fill.baseAmount + fill.baseAmount, legacyQuantity);
});

test("both taker directions and maker prices respect a crossed spread", () => {
  for (const makerPrice of [price, price + 10_000n]) {
    const terms = {
      maxBaseAmount: legacyQuantity,
      buyPrice: price + 10_000n, sellPrice: price, makerPrice,
    };
    const fill = planEvmOrderbookFill(terms);
    assertContractAccepts(fill, terms);
    assert.equal(fill.baseAmount, legacyQuantity);
  }
});

test("narrow spreads use executable quantities without weakening either price", () => {
  const terms = { maxBaseAmount: 21n, buyPrice: scale / 20n + 1n, sellPrice: scale / 20n, makerPrice: scale / 20n };
  const fill = planEvmOrderbookFill(terms);
  assertContractAccepts(fill, terms);
  assert.equal(fill.baseAmount, 20n);
});

test("non-crossing, invalid and non-executable dust fills are skipped", () => {
  const terms = { maxBaseAmount: 1n, buyPrice: price, sellPrice: price, makerPrice: price };
  assert.equal(planEvmOrderbookFill(terms), null);
  assert.equal(planEvmOrderbookFill({ ...terms, maxBaseAmount: 0n }), null);
  assert.equal(planEvmOrderbookFill({ ...terms, buyPrice: price - 1n }), null);
  assert.equal(planEvmOrderbookFill({ ...terms, sellPrice: 0n }), null);
  assert.equal(planEvmOrderbookFill({ ...terms, makerPrice: price + 1n }), null);
});

test("varied prices and partial amounts always satisfy contract integer bounds", () => {
  for (const sellPrice of [1n, 7n, price, scale / 3n, scale, 3n * scale]) {
    for (const spread of [0n, 1n, 97n, scale]) {
      for (const maxBaseAmount of [1n, 21n, scale, legacyQuantity]) {
        const terms = { sellPrice, buyPrice: sellPrice + spread, makerPrice: sellPrice, maxBaseAmount };
        const fill = planEvmOrderbookFill(terms);
        if (fill) assertContractAccepts(fill, terms);
      }
    }
  }
});

const route = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");

test("actual route plans both directions before deriving settlement and accounting amounts", () => {
  const start = route.indexOf("        const matchAvailRaw =");
  const end = route.indexOf("        const isBot =", start);
  assert.ok(start >= 0 && end > start);
  const section = route.slice(start, end);
  for (const side of ["buy", "sell"]) {
    const counter = side === "buy" ? "374.08020941" : "374.08";
    const incoming = side === "buy" ? "374.08" : "374.08020941";
    const context = {
      ...money, planEvmOrderbookFill, orderPriceAllowsFill, side,
      match: { remainingQuantity: counter, price: "0.00000105", fundingRef: "funded" },
      parseEvmOrderbookFundingRef: () => ({ escrowAddress: "0xabc" }),
      incomingOrderbookFunding: { escrowAddress: "0xabc" },
      result: null,
      hasIncomingPriceLimit: true,
      remainingQtyRawTotal: parseUnits(incoming, 18),
      price: 0.00000105, priceText: "0.00000105", LEDGER_DECIMALS: 18,
    };
    // The section's `continue` belongs to the real multi-fill loop.
    const executable = ts.transpileModule(`for (let once = 0; once < 1; once++) {
      ${section}
      result = { fillQtyRaw, fillValueRaw, fillQtyStr, fillValueStr };
    }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    vm.runInNewContext(executable, context);
    assert.equal(context.result.fillQtyStr, "374.08");
    assert.equal(context.result.fillValueStr, "0.000392784");
    assert.equal(context.result.fillQtyRaw, parseUnits("374.08", 18));
  }
  assert.ok(route.indexOf("planEvmOrderbookFill({", start) < route.indexOf("const [claimedMatch]", start));
  assert.match(route, /baseAmount: fillQtyStr,\s+grossQuoteAmount: fillValueStr/);
});

test("order storage and matching use the same validated decimal, not toFixed", () => {
  assert.match(route, /quantity:\s+quantityText,/);
  assert.match(route, /remainingQuantity:\s+quantityText,/);
  assert.match(route, /price:\s+priceText,/);
  assert.match(route, /parseUnits\(quantityText, LEDGER_DECIMALS\)/);
  assert.doesNotMatch(route, /quantity\.toFixed\(18\)|quantity\.toFixed\(LEDGER_DECIMALS\)|price\.toFixed\(LEDGER_DECIMALS\)/);
});

test("matching applies exact limits to triggered stops and screens EVM candidates before its cap", () => {
  assert.match(route, /const hasIncomingPriceLimit = isLimit \|\| isStopTriggered;/);
  assert.match(route, /incomingLimitPriceText = hasIncomingPriceLimit \? priceText : undefined;/);
  assert.match(route, /orderPriceAllowsFill\(side, parseUnits\(priceText!, LEDGER_DECIMALS\), fillPriceRaw\)/);
  assert.doesNotMatch(route, /price\.toFixed\(8\)/);

  const candidateStart = route.indexOf("const walletToWalletCandidateConditions");
  const queryStart = route.indexOf("const counterOrders =", candidateStart);
  const queryEnd = route.indexOf(".limit(500)", queryStart);
  assert.ok(candidateStart >= 0 && queryStart > candidateStart && queryEnd > queryStart);
  const candidateQuery = route.slice(candidateStart, queryEnd);
  assert.match(candidateQuery, /ordersTable\.chainId/);
  assert.match(candidateQuery, /ordersTable\.fundingRef/);
  assert.match(candidateQuery, /BOT_ADDRESS/);
  assert.match(candidateQuery, /walletToWalletCandidateConditions/);
});

test("partially filled IOC market orders atomically cancel and release their remainder", () => {
  assert.match(route, /const cancelIocRemainder = isMarket && timeInForce === "IOC" && !isFullyFilled;/);
  assert.match(route, /await finalizeIocRemainder\(\{/);
  assert.match(route, /status = 'cancelled'[\s\S]*filled_quantity = \$2[\s\S]*WHERE id = \$1 AND status = 'pending'/);
  assert.match(route, /ORDER_REMAINDER_UNLOCK_PENDING/);
});
