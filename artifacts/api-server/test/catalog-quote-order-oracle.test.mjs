import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  catalogPairCandidates, catalogPairIdentityKey, dedupeByCatalogIdentity,
} from "../src/lib/catalogUsdSync.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("catalog quote identity: exact same-network quote leg is bound", () => {
  const coins = [
    { assetId: "simpleswap:erc20:a8", symbol: "A8", network: "ERC20" },
    { assetId: "simpleswap:erc20:usdterc20", symbol: "USDT", network: "ERC20" },
    { assetId: "simpleswap:bsc:usdtbsc", symbol: "USDT", network: "BSC" },
  ];
  const [pair] = catalogPairCandidates(coins, ["USDT"]);
  assert.equal(pair.quoteAssetId, "simpleswap:erc20:usdterc20");
  assert.equal(pair.quoteNetwork, "ERC20");
  assert.equal(pair.executable, false);
  assert.equal(pair.identityVerified, false);
});

test("catalog quote identity: ambiguous quote stays null, never symbol-guessed", () => {
  const coins = [
    { assetId: "simpleswap:sol:foo", symbol: "FOO", network: "SOL" },
    { assetId: "simpleswap:erc20:usdterc20", symbol: "USDT", network: "ERC20" },
    { assetId: "simpleswap:bsc:usdtbsc", symbol: "USDT", network: "BSC" },
  ];
  const [pair] = catalogPairCandidates(coins, ["USDT"]);
  assert.equal(pair.quoteAssetId, null);
  assert.equal(pair.quoteNetwork, null);
});

test("pair identity key: quote assetId case is identity, symbol fallback namespaced", () => {
  const base = { baseAssetId: "simpleswap:sol:foo" };
  const a = catalogPairIdentityKey({ ...base, quoteAssetId: "simpleswap:sol:usdt:AbCdEf" });
  const b = catalogPairIdentityKey({ ...base, quoteAssetId: "simpleswap:sol:usdt:aBcDeF" });
  assert.notEqual(a, b, "Solana-case quote identities must not collapse");
  const sym = catalogPairIdentityKey({ ...base, quoteAsset: "usdt" });
  assert.equal(sym, catalogPairIdentityKey({ ...base, quoteAsset: "USDT" }));
  assert.notEqual(sym, a);
  assert.equal(dedupeByCatalogIdentity([
    { ...base, quoteAssetId: "simpleswap:sol:usdt:AbCdEf" },
    { ...base, quoteAssetId: "simpleswap:sol:usdt:aBcDeF" },
    { ...base, quoteAssetId: "simpleswap:sol:usdt:AbCdEf" },
  ], catalogPairIdentityKey).length, 2);
});

test("catalog sync persists quote_asset_id instead of discarding it as NULL", () => {
  const sync = read("../src/lib/catalogSync.ts");
  assert.doesNotMatch(sync, /base_network, NULL, quote/);
  assert.match(sync, /t\(base_asset_id, base, base_network, quote_asset_id, quote\)/);
  assert.match(sync, /chunk\.map\(c => c\.quoteAssetId\)/);
  const catalog = read("../src/routes/catalog.ts");
  assert.match(catalog, /quoteAssetId, quoteNetwork,/);
  assert.match(catalog, /ORDER BY base, quote, base_asset_id, quote_asset_id/);
});

test("order detail is owner-only: signed proof + uniform 404, no oracle", () => {
  const orders = read("../src/routes/orders.ts");
  const start = orders.indexOf('router.get("/orders/:orderId"');
  const end = orders.indexOf('router.post("/orders/:orderId/reconcile-evm-cancellation"', start);
  assert.ok(start > 0 && end > start);
  const detail = orders.slice(start, end);
  assert.match(detail, /requireWalletReadProof\(req, res, walletAddress\)/);
  assert.match(detail, /!order \|\| !sameWalletAddress\(order\.walletAddress, walletAddress\)/);
  assert.match(detail, /404.*Order not found/);
  // Proof is checked before the row is read, so ids cannot be probed.
  assert.ok(detail.indexOf("requireWalletReadProof") < detail.indexOf("db.select()"));
});

test("cancel flow sends the owner read proof with the order detail read", () => {
  const cancel = read("../../bsv-dex/src/lib/orderbookCancellation.ts");
  assert.match(cancel, /getWalletReadProof\(params\.walletAddress, "orders"/);
  assert.match(cancel, /walletAddress: params\.walletAddress,\s*\n\s*sig: proof\.sig/);
});
