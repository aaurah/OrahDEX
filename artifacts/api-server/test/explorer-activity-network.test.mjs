import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/lib/explorerActivityNetwork.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const evm = `0x${"a".repeat(64)}`;
const bsv = "b".repeat(64);
function load(query = async () => ({ rows: [] })) {
  const exports = {};
  vm.runInNewContext(compiled, { exports, require(name) {
    if (name === "@workspace/db") return { pool: { query } };
    if (name === "./liquidityBot.js") return { BOT_ADDRESS: "BOT_LIQUIDITY_ENGINE" };
    throw Error(`Unexpected dependency ${name}`);
  } });
  return exports;
}

test("a recorded Ethereum trade gets an Ethereum link, never the BSV transaction lookup", () => {
  const result = load().activityTransaction({ txid: evm, network: "Exchange" }, new Map([[evm, 1]]));
  assert.equal(result.network, "Ethereum");
  assert.equal(result.chainId, 1);
  assert.equal(result.transactionUrl, `https://etherscan.io/tx/${evm}`);
  assert.equal(result.onChain, true);
});
test("testnet and supported non-Ethereum chains use their own explorers", () => {
  const api = load();
  for (const [id, host] of [[11155111, "sepolia.etherscan.io"], [137, "polygonscan.com"],
    [8453, "basescan.org"], [42161, "arbiscan.io"]]) {
    const result = api.activityTransaction({ txid: evm, network: "evm" }, new Map([[evm, id]]));
    assert.equal(new URL(result.transactionUrl).host, host);
    assert.equal(result.chainId, id);
  }
});
test("unknown or conflicting chain evidence never defaults a transaction to Ethereum or BSV", () => {
  for (const evidence of [new Map(), new Map([[evm, null]]), new Map([[evm, 123456789]])]) {
    const result = load().activityTransaction({ txid: evm, network: "evm" }, evidence);
    assert.equal(result.transactionUrl, null);
    assert.equal(result.onChain, false);
    assert.notEqual(result.network, "Ethereum");
    assert.notEqual(result.network, "BSV");
  }
});
test("only explicit BSV or an indexed BSV record enables the built-in BSV lookup", () => {
  const api = load();
  const native = api.activityTransaction({ txid: bsv, network: "bsv" }, new Map());
  assert.equal(native.onChain, true); assert.equal(native.network, "BSV");
  assert.equal(native.transactionUrl, null);
  const ambiguous = api.activityTransaction({ txid: bsv, network: "Exchange" }, new Map());
  assert.equal(ambiguous.onChain, false);
  const indexed = api.activityTransaction({ txid: bsv, network: "Exchange" }, new Map(), new Set([bsv]));
  assert.equal(indexed.network, "BSV"); assert.equal(indexed.onChain, true);
});
test("pending placeholders, malformed hashes and injected links are never public transaction links", () => {
  const api = load();
  for (const hash of ["htlc-pending-123", "", null, "javascript:alert(1)", `0x${"f".repeat(40)}`]) {
    const result = api.activityTransaction({ txid: hash, network: "BSV" }, new Map());
    assert.equal(result.txid, null); assert.equal(result.onChain, false);
    assert.equal(result.transactionUrl, null);
  }
});
test("one bounded-result chain lookup serves all displayed hashes and rejects conflicting evidence", async () => {
  const calls = [];
  const other = `0x${"c".repeat(64)}`;
  const api = load(async (sql, values) => {
    calls.push({ sql, values });
    return { rows: [{ txid: evm, chain_min: "1", chain_max: "1" },
      { txid: other, chain_min: "1", chain_max: "137" }] };
  });
  const evidence = await api.fetchActivityChainIds([evm, evm.toUpperCase(), other, bsv, null]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].values[0].length, 2);
  assert.match(calls[0].sql, /GROUP BY lower\(o.txid\)/);
  assert.match(calls[0].sql, /NOT o.is_bot AND NOT o.is_synthetic/);
  assert.equal(evidence.get(evm), 1);
  assert.equal(evidence.get(other), null);
});
test("BSV evidence reads only displayed bare hashes and never broadcasts or manufactures a settlement", async () => {
  const calls = [];
  const api = load(async (sql, values) => {
    calls.push({ sql, values }); return { rows: [{ txid: bsv }] };
  });
  const ids = await api.fetchActivityBsvIds([bsv, bsv, evm, null, "htlc-pending-123"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].values[0].length, 1);
  assert.match(calls[0].sql, /^SELECT txid FROM overlay_records WHERE txid = ANY/);
  assert.ok(ids.has(bsv));
});
test("no transaction metadata queries run when no matching hashes are displayed", async () => {
  const api = load(async () => { throw Error("Unexpected DB call"); });
  assert.equal((await api.fetchActivityChainIds([null, bsv])).size, 0);
  assert.equal((await api.fetchActivityBsvIds([null, evm])).size, 0);
});
test("metadata lookup failures stay explicit rather than inventing a chain", async () => {
  const api = load(async () => { throw Error("DB unavailable"); });
  await assert.rejects(api.fetchActivityChainIds([evm]), /DB unavailable/);
  await assert.rejects(api.fetchActivityBsvIds([bsv]), /DB unavailable/);
});
test("public activity excludes generated orders, retains EVM hashes and omits personal fields", async () => {
  const routes = await readFile(new URL("../src/routes/explorer.ts", import.meta.url), "utf8");
  const activity = routes.slice(routes.indexOf('router.get("/explorer/activity"'));
  assert.match(activity, /FROM orders WHERE NOT is_bot AND NOT is_synthetic/);
  assert.match(activity, /activityReads.run\(cacheKey, async \(\) =>/);
  assert.match(activity, /setCached\(cacheKey, page, 10_000\)/);
  assert.match(activity, /FROM trades WHERE wallet_address IS DISTINCT FROM \$4/);
  assert.match(activity, /\^\(0x\)\?\[a-f0-9\]\{64\}/);
  const mapping = activity.slice(activity.indexOf("const items ="));
  assert.doesNotMatch(mapping, /walletAddress:|wallet_address:|fundingRef:|funding_ref:|signedTx:/);
  assert.match(mapping, /activityTransaction\(row, chainEvidence, bsvEvidence\)/);
});
test("EVM links open a separate explorer and the trade badge makes no universal BSV claim", async () => {
  const page = await readFile(new URL("../../bsv-dex/src/pages/Explorer.tsx", import.meta.url), "utf8");
  assert.match(page, /href=\{item.transactionUrl\} target="_blank" rel="noopener noreferrer"/);
  assert.match(page, /item.network\?\.toLowerCase\(\) === "bsv" && <button/);
  assert.match(page, /Completed pair settlements/);
  assert.match(page, /Only unambiguous EVM chain evidence or indexed BSV transactions are included/);
  const spot = await readFile(new URL("../../bsv-dex/src/pages/Spot.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(spot, /all trades settle on BSV|>BSV Settlement</);
});

test("settlement summaries require completed trade hashes and explicit chain evidence", async () => {
  const routes = await readFile(new URL("../src/routes/explorer.ts", import.meta.url), "utf8");
  const settlement = routes.slice(routes.indexOf('router.get("/explorer/settlements"'));
  assert.match(settlement, /FROM trades t/);
  assert.match(settlement, /o\.chain_id/);
  assert.match(settlement, /overlay_records overlay/);
  assert.match(settlement, /settlement_chain IS NOT NULL/);
  assert.match(settlement, /NOT o\.is_bot AND NOT o\.is_synthetic/);
  assert.doesNotMatch(settlement, /walletAddress:|wallet_address:/);
});
