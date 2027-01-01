import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  withdrawalEnvelopeDecision,
  depositEnvelopeDecision,
  withdrawableDecision,
  completionEvidenceDecision,
  uncertainRefundDecision,
  depositEventDecision,
  bolt11PaymentHash,
} from "../src/lib/dwPolicy.mjs";

const W = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ENV = {
  WITHDRAWAL_MAX_PER_REQUEST: "1",
  WITHDRAWAL_DAILY_CAP_PER_WALLET: "2",
  WITHDRAWAL_DAILY_CAP_SYSTEM: "5",
  DEPOSIT_CREDIT_MAX_PER_EVENT: "3",
  // R30-T5: allowlists are required — fixture configures them explicitly.
  WITHDRAWAL_WALLET_ALLOWLIST: W,
  DEPOSIT_WALLET_ALLOWLIST: W,
};
const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

// DW-11 envelope
test("DW11 missing caps deny withdrawal", () => {
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" }, {}).allowed, false);
});
test("DW11 malformed cap denies", () => {
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" },
    { ...ENV, WITHDRAWAL_MAX_PER_REQUEST: "lots" }).code, "DW_ENVELOPE_NOT_CONFIGURED");
});
test("DW11 per-request cap", () => {
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "1.1" }, ENV).code, "DW_PER_REQUEST_CAP");
});
test("DW11 wallet daily cap counts usage", () => {
  assert.equal(withdrawalEnvelopeDecision(
    { walletAddress: W, amount: "0.6", walletDailyUsed: "1.5" }, ENV).code, "DW_DAILY_WALLET_CAP");
});
test("DW11 system daily cap counts usage", () => {
  assert.equal(withdrawalEnvelopeDecision(
    { walletAddress: W, amount: "0.6", systemDailyUsed: "4.5" }, ENV).code, "DW_DAILY_SYSTEM_CAP");
});
test("DW11 concurrent reservations cannot both fit wallet cap", () => {
  const first = withdrawalEnvelopeDecision({ walletAddress: W, amount: "1", walletDailyUsed: "1" }, ENV);
  const second = withdrawalEnvelopeDecision({ walletAddress: W, amount: "1", walletDailyUsed: "2" }, ENV);
  assert.equal(first.allowed, true);
  assert.equal(second.allowed, false);
});
test("DW11 allowlist rejects unlisted wallet", () => {
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" },
    { ...ENV, WITHDRAWAL_WALLET_ALLOWLIST: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }).code,
    "DW_WALLET_NOT_ALLOWLISTED");
});
test("DW11 allowlist accepts listed wallet case-insensitively", () => {
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W.toUpperCase(), amount: "0.1" },
    { ...ENV, WITHDRAWAL_WALLET_ALLOWLIST: W }).allowed, true);
});
test("DW11 malformed allowlist denies", () => {
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" },
    { ...ENV, WITHDRAWAL_WALLET_ALLOWLIST: "x" }).code, "DW_ALLOWLIST_INVALID");
});
test("DW11 deposit missing cap denies", () => {
  assert.equal(depositEnvelopeDecision({ walletAddress: W, amount: "1" }, {}).allowed, false);
});
test("DW11 deposit per-event cap", () => {
  assert.equal(depositEnvelopeDecision({ walletAddress: W, amount: "3.1" }, ENV).code, "DW_PER_EVENT_CAP");
});
test("R30-T5 missing withdrawal allowlist denies (never optional-open)", () => {
  const { WITHDRAWAL_WALLET_ALLOWLIST, ...noAllowlist } = ENV;
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" }, noAllowlist).code,
    "DW_ALLOWLIST_REQUIRED");
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" },
    { ...ENV, WITHDRAWAL_WALLET_ALLOWLIST: "" }).allowed, false);
  assert.equal(withdrawalEnvelopeDecision({ walletAddress: W, amount: "0.1" },
    { ...ENV, WITHDRAWAL_WALLET_ALLOWLIST: "  " }).allowed, false);
});
test("R30-T5 missing deposit allowlist denies (never optional-open)", () => {
  const { DEPOSIT_WALLET_ALLOWLIST, ...noAllowlist } = ENV;
  assert.equal(depositEnvelopeDecision({ walletAddress: W, amount: "1" }, noAllowlist).code,
    "DW_ALLOWLIST_REQUIRED");
  assert.equal(depositEnvelopeDecision({ walletAddress: W, amount: "1" },
    { ...ENV, DEPOSIT_WALLET_ALLOWLIST: "" }).allowed, false);
});
test("DW11 deposit within cap allowed", () => {
  assert.equal(depositEnvelopeDecision({ walletAddress: W, amount: "3" }, ENV).allowed, true);
});

// DW-04 seeded retry
test("DW04 seeded funds not withdrawable on retry", () => {
  assert.equal(withdrawableDecision({
    rows: [{ available: "10", seeded: "10", wallet_address: W }], amount: "1" }).allowed, false);
});
test("DW04 only unseeded portion withdrawable", () => {
  assert.equal(withdrawableDecision({
    rows: [{ available: "10", seeded: "9", wallet_address: W }], amount: "1" }).allowed, true);
  assert.equal(withdrawableDecision({
    rows: [{ available: "10", seeded: "9", wallet_address: W }], amount: "1.1" }).allowed, false);
});
test("DW04 duplicate balance rows fail closed", () => {
  assert.equal(withdrawableDecision({
    rows: [{ available: "1", seeded: "0" }, { available: "1", seeded: "0" }], amount: "1" }).code,
    "DUPLICATE_BALANCE_ROWS");
});

// DW-05 completion evidence
const ROW = { txid: null, network: "eth", asset: "ETH", amount: "0.5", recipient: W };
const EVIDENCE = { source: "server", verified: true, txid: "0xabc", network: "eth", asset: "ETH",
  amount: "0.5", recipient: W, confirmations: 12 };
test("DW05 completion without txid denied", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, evidence: EVIDENCE }).code, "DW_TXID_REQUIRED");
});
test("DW05 completion without verified evidence denied", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, txid: "0xabc" }).code, "DW_EVIDENCE_REQUIRED");
});
test("DW05 wrong recipient evidence denied", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, txid: "0xabc",
    evidence: { ...EVIDENCE, recipient: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } }).code,
    "DW_EVIDENCE_RECIPIENT_MISMATCH");
});
test("DW05 wrong amount evidence denied", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, txid: "0xabc",
    evidence: { ...EVIDENCE, amount: "0.4" } }).code, "DW_EVIDENCE_AMOUNT_MISMATCH");
});
test("DW05 wrong network evidence denied", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, txid: "0xabc",
    evidence: { ...EVIDENCE, network: "base" } }).code, "DW_EVIDENCE_NETWORK_MISMATCH");
});
test("DW05 reused txid denied", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, txid: "0xabc",
    evidence: EVIDENCE, txidAlreadyUsed: true }).code, "DW_TXID_REUSED");
});
test("DW05 insufficient confirmations denied", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, txid: "0xabc",
    evidence: { ...EVIDENCE, confirmations: 0 } }).code, "DW_EVIDENCE_CONFIRMATIONS");
});
test("DW05 matching verified evidence allowed", () => {
  assert.equal(completionEvidenceDecision({ row: ROW, txid: "0xabc", evidence: EVIDENCE }).allowed, true);
});

// DW-06 uncertain refund
test("DW06 processing refund without reconciliation denied", () => {
  assert.equal(uncertainRefundDecision({ row: { status: "processing", txid: null } }).code,
    "DW_RECONCILIATION_REQUIRED");
});
test("DW06 operator boolean alone denied", () => {
  assert.equal(uncertainRefundDecision({ row: { status: "processing", txid: null },
    reconciliation: { verifiedNoBroadcast: true } }).allowed, false);
});
test("DW06 known txid blocks refund", () => {
  assert.equal(uncertainRefundDecision({ row: { status: "processing", txid: "0xabc" },
    reconciliation: { verifiedNoBroadcast: true, method: "rpc", checkedAt: "2026-12-29" } }).code,
    "DW_TXID_PRESENT");
});
test("DW06 verified reconciliation allows refund", () => {
  assert.equal(uncertainRefundDecision({ row: { status: "processing", txid: null },
    reconciliation: { source: "server", verifiedNoBroadcast: true, journalVersion: 1,
      attemptStates: ["no_broadcast"], method: "attempt journal", checkedAt: "2026-12-29" } }).allowed, true);
});
test("DW06 pending refund needs no reconciliation", () => {
  assert.equal(uncertainRefundDecision({ row: { status: "pending", txid: null } }).allowed, true);
});

// DW-07 deposit events
const EVENT = { verified: true, txId: "0xdef", outputId: "0", chainId: 1,
  ownerWallet: W, asset: "ETH", amount: "1", confirmations: 12 };
test("DW07 watermark delta without event denied", () => {
  assert.equal(depositEventDecision({ ownerWallet: W, asset: "ETH", amount: "1" }).code,
    "DW_DEPOSIT_EVENT_REQUIRED");
});
test("DW07 wrong owner event denied", () => {
  assert.equal(depositEventDecision({ event: { ...EVENT, ownerWallet: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    ownerWallet: W, asset: "ETH", amount: "1" }).code, "DW_DEPOSIT_EVENT_OWNER");
});
test("DW07 wrong amount event denied", () => {
  assert.equal(depositEventDecision({ event: EVENT, ownerWallet: W, asset: "ETH", amount: "2" }).code,
    "DW_DEPOSIT_EVENT_AMOUNT");
});
test("DW07 unconfirmed event denied", () => {
  assert.equal(depositEventDecision({ event: { ...EVENT, confirmations: 0 },
    ownerWallet: W, asset: "ETH", amount: "1" }).code, "DW_DEPOSIT_EVENT_CONFIRMATIONS");
});
test("DW07 verified event allowed with stable key", () => {
  const d = depositEventDecision({ event: EVENT, ownerWallet: W, asset: "ETH", amount: "1" });
  assert.equal(d.allowed, true);
  assert.equal(d.eventKey, "1:0xdef:0");
});

// DW-10 BOLT11 payment hash (synthetic bech32 invoice)
function syntheticInvoice(hashHex, hrp = "lnbc10u") {
  const charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const values = [0, 0, 0, 0, 0, 0, 0]; // timestamp
  const hashBytes = Buffer.from(hashHex, "hex");
  let acc = 0, bits = 0;
  const data = [];
  for (const b of hashBytes) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); }
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  while (data.length < 52) data.push(0);
  values.push(1, Math.floor(52 / 32), 52 % 32, ...data.slice(0, 52));
  values.push(...Array(104).fill(0)); // signature
  values.push(...Array(6).fill(0)); // checksum placeholder
  return `${hrp}1${values.map((v) => charset[v]).join("")}`;
}
test("DW10 payment hash decoded canonically", () => {
  const hash = "ab".repeat(32);
  assert.equal(bolt11PaymentHash(syntheticInvoice(hash)), hash);
});
test("DW10 equivalent representations share payment hash", () => {
  const hash = "cd".repeat(32);
  assert.equal(bolt11PaymentHash(syntheticInvoice(hash, "lnbc10u")),
    bolt11PaymentHash(syntheticInvoice(hash, "lnbc1000n").toUpperCase().replace("LNBC", "lnbc")));
});
test("DW10 garbage invoice has no payment hash", () => {
  assert.equal(bolt11PaymentHash("lnbc10u1qqqq"), null);
  assert.equal(bolt11PaymentHash(null), null);
});

// Wiring: halt rechecks at irreversible boundaries
test("DW02 processor rechecks before every broadcast path", () => {
  const s = src("lib/withdrawalProcessor.ts");
  assert.ok(s.indexOf("assertWithdrawalsAllowed();") < s.indexOf("walletClient.sendTransaction"));
  assert.ok(s.lastIndexOf("assertWithdrawalsAllowed();", s.indexOf("await buildAndBroadcastBsvTx")) > 0);
  assert.ok(s.lastIndexOf("assertWithdrawalsAllowed();", s.indexOf("await broadcastSolTx")) > 0);
  assert.ok(s.includes('spotGateDecision("withdrawals"'));
});
test("DW03 deposit credit rechecks inside transaction", () => {
  const s = src("lib/depositAddresses.ts");
  assert.ok(s.indexOf("freshGate") > s.indexOf('client.query("BEGIN")'));
  assert.ok(s.indexOf("freshGate") < s.indexOf("creditBalanceCanonical(client, owner"));
});
test("DW08 watchers recheck before credit mutation", () => {
  for (const f of ["lib/bsvDepositWatcher.ts", "lib/evmDepositWatcher.ts"]) {
    const s = src(f);
    assert.ok(s.includes("depositEventDecision"), f);
    assert.ok(s.indexOf("freshGate") < s.lastIndexOf("creditBalanceCanonical"), f);
  }
});
test("DW09 lightning gates entry, pre-debit and pre-payment", () => {
  const s = src("routes/lightning.ts");
  assert.equal(s.split('spotGateDecision("withdrawals"').length - 1, 3);
  assert.ok(s.indexOf("prePayGate") < s.indexOf("sendPayment({ paymentRequest })"));
  assert.ok(s.includes("bolt11PaymentHash(paymentRequest)"));
});
test("DW12 bulk retry rechecks per item before claim", () => {
  const s = src("routes/admin.ts");
  const bulk = s.slice(s.indexOf("/retry-pending-withdrawals"));
  assert.ok(bulk.indexOf("itemGate") < bulk.indexOf("Bulk retry claimed"));
});
test("DW04/DW05/DW06 withdrawals route wiring", () => {
  const s = src("routes/withdrawals.ts");
  assert.ok(s.includes("withdrawableDecision({ rows: balRows"));
  assert.ok(s.includes("completionEvidenceDecision"));
  assert.ok(s.includes("uncertainRefundDecision"));
  assert.ok(!s.includes("confirmNoBroadcast"));
  assert.ok(s.includes("lockAndDailyWithdrawalUsage"));
  assert.ok(src("lib/withdrawalAttempts.ts").includes("pg_advisory_xact_lock"));
});
