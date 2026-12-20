import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
async function loadLib(path) {
  const source = await read(path);
  const api = {};
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports: api, URL });
  return api;
}
const fee = await loadLib("../src/lib/orderFee.ts");
const evidence = await loadLib("../src/lib/settlementEvidence.ts");
const plain = (value) => JSON.parse(JSON.stringify(value));

const EVM_TX = `0x${"ab".repeat(32)}`;
const BSV_TX = "cd".repeat(32);

// ── FE02: fee derives from config, 0.10 order-book vs 0.30 swap ─────────────

test("FE02: market taker fee config drives label and estimate (0.10% and 0.30%)", () => {
  assert.deepEqual(
    plain(fee.resolveOrderFee({ walletOrderbookAvailable: false, marketTakerFee: 0.001 })),
    { rate: 0.001, source: "market-config", label: "0.10%" },
  );
  const swapLike = fee.resolveOrderFee({ walletOrderbookAvailable: false, marketTakerFee: "0.003" });
  assert.equal(swapLike.label, "0.30%");
  assert.equal(fee.estimateOrderFee(1000, swapLike), 3);
  assert.equal(fee.formatFeePercent(0.00025), "0.025%");
});

test("FE02: Ethereum escrow route uses contract feeBps and never falls back to market fee", () => {
  assert.deepEqual(
    plain(fee.resolveOrderFee({
      walletOrderbookAvailable: true, escrowFeeBps: 10, marketTakerFee: 0.003,
    })),
    { rate: 0.001, source: "ethereum-escrow", label: "0.10%" },
  );
  for (const escrowFeeBps of [undefined, null, -1, 201, 10.5, "10"]) {
    const resolved = fee.resolveOrderFee({
      walletOrderbookAvailable: true, escrowFeeBps, marketTakerFee: 0.001,
    });
    assert.equal(resolved.rate, null, String(escrowFeeBps));
    assert.equal(resolved.label, null);
  }
});

test("FE02: unreadable market fee is unknown, not an invented percentage", () => {
  for (const marketTakerFee of [undefined, null, NaN, -0.001, 0.5, "abc", ""]) {
    const resolved = fee.resolveOrderFee({ walletOrderbookAvailable: false, marketTakerFee });
    assert.equal(resolved.rate, null, String(marketTakerFee));
    assert.equal(fee.estimateOrderFee(1000, resolved), null);
  }
  assert.equal(fee.resolveOrderFee({ walletOrderbookAvailable: false, marketTakerFee: 0 }).label, "0.00%");
});

test("FE02: order forms contain no hard-coded order-book fee label or rate", async () => {
  const [form, mobile, support] = await Promise.all([
    read("../src/components/trading/OrderForm.tsx"),
    read("../src/pages/mobile/MobileTrade.tsx"),
    read("../src/pages/Support.tsx"),
  ]);
  assert.doesNotMatch(form, /0\.30%|FEE_RATE\s*=\s*0\.001/);
  assert.match(form, /useOrderFee/);
  assert.match(form, /estimateOrderFee\(total, orderFee\)/);
  assert.doesNotMatch(mobile, /const FEE_RATE = 0\.001|fillPrice \* 0\.001/);
  assert.match(mobile, /useOrderFee/);
  assert.match(mobile, /Number\(o\.fee \?\? 0\)/);
  assert.doesNotMatch(support, /Spot trading fees are 0\.30%/);
  assert.match(support, /AMM swap fee is 0\.30%/);
});

// ── FE01: settlement evidence states ─────────────────────────────────────────

test("FE01: local-only and HTLC placeholder references are never settled on-chain", () => {
  const local = evidence.classifyOrderSettlement({
    matched: true,
    settlementTxid: `local:${BSV_TX}`,
    explorerUrl: `https://whatsonchain.com/tx/local:${BSV_TX}`,
    settlement: { type: "bsv_opreturn", evidenceState: "local_record_only", wasRealBroadcast: false },
  });
  assert.equal(local.state, "local_record_only");
  assert.equal(local.txid, null);
  assert.equal(local.explorerUrl, null);

  const htlc = evidence.classifyOrderSettlement({
    matched: true,
    settlementTxid: "htlc-pending-0123456789abcdef",
    explorerUrl: "https://etherscan.io/address/0xabc",
    settlement: { type: "evm_htlc", evidenceState: "htlc_pending", wasRealBroadcast: false },
  });
  assert.equal(htlc.state, "htlc_pending");
  assert.equal(htlc.txid, null);
  assert.equal(htlc.explorerUrl, null);
});

test("FE01: broadcast hash without confirmation proof is not confirmed settlement", () => {
  const broadcast = evidence.classifyOrderSettlement({
    matched: true,
    settlementTxid: BSV_TX,
    explorerUrl: `https://whatsonchain.com/tx/${BSV_TX}`,
    settlement: { type: "bsv_opreturn", evidenceState: "broadcast_unconfirmed", wasRealBroadcast: true },
  });
  assert.equal(broadcast.state, "broadcast_unconfirmed");
  assert.equal(broadcast.txid, BSV_TX);
  assert.match(evidence.settlementEvidenceCopy(broadcast.state).detail, /not been verified/);

  // A declared confirmation with no real hash, or a contrary broadcast flag,
  // is downgraded rather than trusted.
  assert.equal(evidence.classifyOrderSettlement({
    matched: true, settlement: { evidenceState: "confirmed_onchain" },
  }).state, "ledger_recorded");
  assert.equal(evidence.classifyOrderSettlement({
    matched: true, settlementTxid: EVM_TX,
    settlement: { evidenceState: "confirmed_onchain", wasRealBroadcast: false },
  }).state, "local_record_only");
});

test("FE01: confirmed Ethereum escrow settlement and 202 pending are distinct", () => {
  const confirmed = evidence.classifyOrderSettlement({
    matched: true,
    settlementTxid: EVM_TX,
    explorerUrl: `https://etherscan.io/tx/${EVM_TX}`,
    settlement: { type: "evm_orderbook", evidenceState: "confirmed_onchain", wasRealBroadcast: true },
  });
  assert.equal(confirmed.state, "confirmed_onchain");
  assert.equal(confirmed.explorerUrl, `https://etherscan.io/tx/${EVM_TX}`);

  for (const data of [
    { matched: false, code: "SETTLEMENT_CONFIRMATION_PENDING", settlementTxid: EVM_TX },
    { matched: true, code: "ORDER_REMAINDER_UNLOCK_PENDING", settlementTxid: EVM_TX },
    { matched: false, settlementPending: true, settlementTxid: EVM_TX },
    { matched: false, status: "settlement_pending", settlementTxid: EVM_TX },
  ]) {
    assert.equal(evidence.classifyOrderSettlement(data).state, "pending_confirmation");
  }
  assert.equal(evidence.classifyOrderSettlement({ matched: false, status: "open" }).state, "open");
  // Explorer links that do not reference the transaction are dropped.
  assert.equal(evidence.classifyOrderSettlement({
    matched: true, settlementTxid: EVM_TX,
    explorerUrl: "https://etherscan.io/address/0x1111111111111111111111111111111111111111",
    settlement: { type: "evm_orderbook" },
  }).explorerUrl, null);
});

test("FE01: trade surfaces key on-chain claims off evidence state", async () => {
  const [form, mobile, explorer] = await Promise.all([
    read("../src/components/trading/OrderForm.tsx"),
    read("../src/pages/mobile/MobileTrade.tsx"),
    read("../src/components/trading/SettlementExplorer.tsx"),
  ]);
  for (const src of [form, mobile]) {
    assert.match(src, /classifyOrderSettlement/);
    assert.doesNotMatch(src, /isEvm\s*\n?\s*\? `\+[^`]*settled on-chain/);
    assert.doesNotMatch(src, /Trade Matched & Settled On-Chain/);
  }
  assert.doesNotMatch(explorer, /Verified on-chain/);
  assert.match(explorer, /not verified on-chain/);
  assert.match(explorer, /Status check failed/);
});

// ── FE05: Publish social post wording ────────────────────────────────────────

test("FE05: create-post surfaces say off-chain and chain is metadata only", async () => {
  const [desktop, mobile] = await Promise.all([
    read("../src/pages/NFT.tsx"),
    read("../src/pages/mobile/MobileNFT.tsx"),
  ]);
  for (const src of [desktop, mobile]) {
    assert.match(src, /Publish (free )?off-chain social post/);
    assert.doesNotMatch(src, /Publish to BSV|Publish social post</);
    assert.match(src, /metadata only/);
  }
  assert.doesNotMatch(mobile, /Posting on/);
  assert.doesNotMatch(mobile, /Supported Chains/);
});
