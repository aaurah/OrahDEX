import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import crypto from "node:crypto";
import vm from "node:vm";
import ts from "typescript";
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
  assert.match(detail, /requireWalletReadProof\(req, res, walletAddress, "orders"\)/);
  assert.match(detail, /!order \|\| !sameWalletAddress\(order\.walletAddress, walletAddress\)/);
  assert.match(detail, /404.*Order not found/);
  // Proof is checked before the row is read, so ids cannot be probed.
  assert.ok(detail.indexOf("requireWalletReadProof") < detail.indexOf("db.select()"));
});

test("cancel flow sends the owner read proof in headers, never in the URL", () => {
  const cancel = read("../../bsv-dex/src/lib/orderbookCancellation.ts");
  assert.match(cancel, /getWalletReadProof\(params\.walletAddress, "orders"/);
  assert.match(cancel, /"x-wallet-read-sig": proof\.sig/);
  assert.match(cancel, /"x-wallet-read-nonce": proof\.nonce/);
  assert.match(cancel, /"x-wallet-read-expires": String\(proof\.expiresAt\)/);
  // Only the public wallet address may ride in the query string.
  assert.match(cancel, /new URLSearchParams\(\{ walletAddress: params\.walletAddress \}\)/);
  assert.doesNotMatch(cancel, /sig: proof\.sig, nonce: proof\.nonce/);
  // Cross-origin preflight must allow the proof headers.
  const cors = read("../src/lib/corsOrigins.ts");
  for (const header of ["x-wallet-read-sig", "x-wallet-read-bundle", "x-wallet-read-nonce", "x-wallet-read-expires"]) {
    assert.ok(cors.includes(`"${header}"`), `${header} missing from CORS allowlist`);
  }
});

test("T3a guard: query proof rejected, header proof single-use, scope exact", () => {
  const source = read("../src/lib/walletReadAccess.ts");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, console, Date, Number, String, Math, Buffer,
    require: (name) => {
      if (name === "node:crypto") return crypto;
      if (name === "./walletAuth.js") {
        return {
          verifyWalletMessageSignature: (_wallet, _message, signature) => { void _message; void _wallet;
            if (signature !== "good-sig") throw new Error("bad signature");
          },
        };
      }
      throw new Error(`Unexpected test dependency: ${name}`);
    },
  });
  const wallet = `0x${"1".repeat(40)}`;
  const challenge = exports.issueWalletReadChallenge(wallet, "orders");
  const headers = nonce => ({
    "x-wallet-read-sig": "good-sig",
    "x-wallet-read-bundle": challenge.bundleId,
    "x-wallet-read-nonce": nonce,
    "x-wallet-read-expires": String(challenge.expiresAt),
  });
  const response = () => ({
    statusCode: 200, body: null,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });
  const req = (query, hdrs, path = "/orders/abc") =>
    ({ method: "GET", path, baseUrl: "/api", query, headers: hdrs });
  // Query-string proof must not authenticate, alone or with valid headers.
  const queryRes = response();
  assert.equal(exports.requireWalletReadProof(
    req({ sig: "good-sig", nonce: challenge.nonces[0], expiresAt: String(challenge.expiresAt) }, {}),
    queryRes, wallet, "orders"), false);
  assert.equal(queryRes.statusCode, 401);
  assert.equal(exports.requireWalletReadProof(
    req({ sig: "good-sig" }, headers(challenge.nonces[0])), response(), wallet, "orders"), false);
  // Header proof authenticates exactly once; replay is rejected.
  assert.equal(exports.requireWalletReadProof(
    req({}, headers(challenge.nonces[0])), response(), wallet, "orders"), true);
  assert.equal(exports.requireWalletReadProof(
    req({}, headers(challenge.nonces[0])), response(), wallet, "orders"), false, "replay");
  // Orders scope never unlocks a portfolio path, and vice versa the
  // nonce remains spendable on its own scope.
  assert.equal(exports.requireWalletReadProof(
    req({}, headers(challenge.nonces[1]), "/balances"), response(), wallet, "portfolio"), false);
  assert.equal(exports.requireWalletReadProof(
    req({}, headers(challenge.nonces[1])), response(), wallet, "orders"), true);
});

test("pair identity PK + pricing suppress ambiguous quote identity", () => {
  const sync = read("../src/lib/catalogSync.ts");
  assert.doesNotMatch(sync, /PRIMARY KEY \(base_asset_id, quote\)/);
  assert.match(sync, /uq_pair_matrix_v2_identity/);
  assert.match(sync, /COALESCE\(quote_asset_id, ''\)/);
  const catalog = read("../src/routes/catalog.ts");
  assert.match(catalog, /identityBound \? usdOf\(b\) : null/);
  assert.match(catalog, /quote_identity_ambiguous_symbol_price_suppressed/);
});
