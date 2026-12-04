import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import express from "express";

async function load(path, deps = {}) {
  const exports = {};
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports, URL, AbortSignal, Date, Error, process: { env: {} },
    require(name) {
      if (!(name in deps)) throw Error(`Unexpected import: ${name}`);
      return deps[name];
    },
    fetch() { throw Error("External network forbidden in merge regression tests"); },
  });
  return exports;
}

const safety = await load("../src/lib/routeQuoteSafety.ts");
const identity = await load("../src/lib/lifiChainIdentity.ts");
const exact = await load("../src/lib/exactTokenAmount.ts");
const lifi = await load("../src/lib/lifi.ts", {
  "./logger.js": { logger: { warn() {}, debug() {} } },
  "./boundedMap.js": { BoundedMap: class extends Map { constructor() { super(); } } },
  "./routeQuoteSafety.js": safety,
  "./lifiChainIdentity.js": identity,
});

async function withRouter(run) {
  const requests = [];
  const api = await load("../src/routes/lifi.ts", {
    express,
    "../lib/exactTokenAmount.js": exact,
    "../lib/lifi.js": {
      ...lifi,
      getLifiQuote: async args => {
        requests.push(args);
        return {
          fromAmountAtomic: safety.decimalAmountToAtomic(
            args.fromAmount, lifi.resolveLifiToken(args.fromSymbol, args.fromChain).decimals),
          termsVerified: true, executionReady: false,
        };
      },
      getLifiRoutes: async args => { requests.push(args); return []; },
    },
  });
  const app = express();
  app.use("/api", api.default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const get = async (path, params) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/lifi/${path}?${new URLSearchParams(params)}`);
    return { status: response.status, body: await response.json() };
  };
  try { await run(get, requests); }
  finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test("merged LI.FI routes retain chain aliases and exact per-token amount validation", async () => {
  await withRouter(async (get, requests) => {
    const base = {
      from: "ETH", to: "USDC", amount: "1.000000000000000001",
      fromChain: "eip155:1", toChain: "base", fromAddress: `0x${"12".repeat(20)}`,
    };
    const valid = await get("quote", base);
    assert.equal(valid.status, 200);
    assert.equal(valid.body.fromAmountAtomic, "1000000000000000001");
    assert.equal(valid.body.fromChain, "eth");
    assert.equal(valid.body.toChain, "bas");
    assert.equal(valid.body.executionReady, false);
    assert.equal(valid.body.executionVerified, false);
    assert.equal(valid.body.quoteOnly, true);
    assert.equal(requests[0].fromAmount, base.amount);
    for (const path of ["quote", "routes"]) {
      for (const changes of [
        { fromChain: "eip155:99999" }, { toChain: "unknown" },
        { from: "USDC", amount: "0.0000001" }, { amount: "1e18" },
        { amount: "01" }, { amount: "0" }, { amount: "9".repeat(111) },
        { to: "ETH", toChain: "1" },
      ]) assert.equal((await get(path, { ...base, ...changes })).status, 400);
    }
    assert.equal(requests.length, 1, "invalid input must not request a provider quote");
    assert.equal((await get("quote", { ...base, to: "ETH", toChain: "base" })).status, 200,
      "same symbol on different chains remains discoverable");
  });
});

test("merged LI.FI support metadata never promotes registry eligibility to executable trading", async () => {
  await withRouter(async get => {
    const valid = await get("supported", { from: "USDC", to: "USDC", fromChain: "1", toChain: "base" });
    assert.equal(valid.body.registryEligible, true);
    assert.equal(valid.body.assetsListed, true);
    assert.equal(valid.body.pairSupported, false);
    assert.equal(valid.body.executableQuoteRequired, true);
    assert.equal(valid.body.executionVerified, false);
    assert.equal(valid.body.state, "quote_required");
    assert.equal(valid.body.fromChain, "eth");
    assert.equal(valid.body.toChain, "bas");
    for (const params of [
      { from: "USDC", to: "USDC", fromChain: "base", toChain: "bas" },
      { from: "USDC", to: "ETH", fromChain: "eip155:99999" },
    ]) {
      const blocked = await get("supported", params);
      assert.equal(blocked.body.registryEligible, false);
      assert.equal(blocked.body.pairSupported, false);
      assert.equal(blocked.body.executionVerified, false);
      assert.equal(blocked.body.state, "unavailable");
    }
  });
});
