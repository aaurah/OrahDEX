import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const source = await readFile(new URL("../src/routes/orders.ts", import.meta.url), "utf8");
const start = source.indexOf('router.get("/orders",');
const end = source.indexOf('// ── POST /orders/bsv-challenge', start);
assert.ok(start > 0 && end > start);
const compiled = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const wallet = `0x${"a".repeat(40)}`;
function fixture(strict = false) {
  let handler;
  const queries = [];
  const table = new Proxy({}, { get: (_target, name) => { void _target; return { column: name }; } });
  const sql = (parts, ...values) => ({ text: parts.join("?"), values });
  const op = name => (...values) => ({ operation: name, values });
  const db = { select(fields) {
    const q = { fields }; queries.push(q);
    return {
      from() { return this; }, where(value) { q.where = value; return this; },
      orderBy(...value) { q.order = value; return this; }, limit(value) { q.limit = value; return this; },
      async offset(value) { q.offset = value; return [{ id: "owned", walletAddress: wallet, symbol: "A8/ETH" }]; },
      then(resolve, reject) { return Promise.resolve([{ total: 301, active: 17, selected: 82 }]).then(resolve, reject); },
    };
  } };
  vm.runInNewContext(compiled, {
    router: { get: (_path, callback) => { void _path; handler = callback; } }, db, ordersTable: table,
    sql, eq: op("eq"), and: op("and"), desc: op("desc"),
    detectIsEvmAddress: value => /^0x[a-f\d]{40}$/i.test(value),
    requireWalletReadProof: (req, res, walletAddress, scope) => {
      assert.equal(walletAddress.toLowerCase(), wallet.toLowerCase());
      assert.equal(scope, "orders");
      // Headers-only (R30 T3a): query proof never authenticates.
      if (req.query.sig || req.headers["x-wallet-read-sig"] !== "test-signature" ||
          !req.headers["x-wallet-read-bundle"] || !req.headers["x-wallet-read-nonce"]) {
        res.status(401).json({ error: "proof required" });
        return false;
      }
      return true;
    },
    serializeOrder: row => row, process: { env: { REQUIRE_ORDER_READ_SIG: strict ? "true" : "false" } },
  });
  return { queries, async request(query, headers = validHeaders) {
    const response = { code: 200, body: null, headers: {},
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; return this; },
      setHeader(name, value) { this.headers[name] = value; },
    };
    await handler({ method: "GET", path: "/orders", baseUrl: "/api", query, headers,
      log: { error(error) { throw error.err; } } }, response);
    return response;
  } };
}
const validProof = {};
const validHeaders = {
  "x-wallet-read-sig": "test-signature",
  "x-wallet-read-bundle": "test-bundle",
  "x-wallet-read-nonce": "0.test-nonce",
  "x-wallet-read-expires": String(Math.floor(Date.now() / 1000) + 60),
};
test("wallet pages retain array responses and default limits without adding count queries for legacy clients", async () => {
  const f = fixture();
  const response = await f.request({ walletAddress: wallet, ...validProof });
  assert.equal(response.code, 200); assert.ok(Array.isArray(response.body));
  assert.equal(f.queries.length, 1); assert.equal(f.queries[0].limit, 50);
  assert.equal(f.queries[0].offset, 0);
});
test("selected-pair ranking does not filter other pairs, and counts cover the entire matching wallet", async () => {
  const f = fixture();
  const response = await f.request({ walletAddress: wallet, ...validProof, prioritizeSymbol: "A8-ETH",
    includeTotals: "true", offset: "200", limit: "9999" });
  assert.equal(response.headers["X-Orders-Total"], "301");
  assert.equal(response.headers["X-Orders-Active"], "17");
  assert.equal(response.headers["X-Orders-Selected-Pair"], "82");
  assert.equal(f.queries.length, 2);
  const [counts, page] = f.queries;
  assert.equal(counts.where.values.length, 1, "only the wallet is a filter");
  assert.equal(page.where.values.length, 1);
  assert.equal(page.limit, 200); assert.equal(page.offset, 200);
  assert.match(page.order[0].text, /CASE WHEN/);
  assert.equal(page.order[0].values[1], "A8/ETH");
  assert.equal(page.order[1].values[0].column, "createdAt");
  assert.equal(page.order[2].values[0].column, "id");
  assert.match(counts.fields.active.text, /'pending','processing'/);
});
test("invalid offsets and missing wallets are rejected before any database reads", async () => {
  for (const offset of ["-1", "1.5", "no", "Infinity"]) {
    const f = fixture(); assert.equal((await f.request({ walletAddress: wallet, ...validProof, offset })).code, 400);
    assert.equal(f.queries.length, 0);
  }
  const f = fixture(); assert.equal((await f.request({})).code, 400);
});
test("pagination never bypasses required wallet ownership proof", async () => {
  const f = fixture(true);
  assert.equal((await f.request({ walletAddress: wallet, includeTotals: "true", offset: "200" }, {})).code, 401);
  assert.equal((await f.request({ walletAddress: wallet, sig: "test-signature" })).code, 401,
    "query proof rejected even with valid headers");
  assert.equal(f.queries.length, 0);
});
