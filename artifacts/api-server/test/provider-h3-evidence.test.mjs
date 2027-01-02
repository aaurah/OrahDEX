// H3 (REAUDIT29) behavioural tests: venue status id binding,
// provider_reported labelling, per-venue payoutAmount semantics, and
// on-chain EVM payout/refund verification fail-closed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseChangellyStatus, parseChangeNowStatus, parseSimpleSwapStatus,
  parseStealthExStatus, parseSwapzoneStatus,
  evaluateEvmTransferEvidence, decimalToRawCeil, ERC20_TRANSFER_TOPIC,
} from "../src/lib/providerStatusEvidence.mjs";
import {
  providerSwapPayoutReconciliation, getProviderSwapStatus,
  createMemoryProviderSwapStore,
} from "../src/lib/providerSwapExecution.mjs";

const RECIP = "0x1111111111111111111111111111111111111111";
const REFUND = "0x2222222222222222222222222222222222222222";
const OWNER = "0x3333333333333333333333333333333333333333";
const PAY_TX = "0x" + "a".repeat(64);
const REF_TX = "0x" + "b".repeat(64);
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";

test("H3 changelly: id binding + net-of-fee payoutAmount", () => {
  const row = { id: "cl-1", status: "finished", payoutHash: PAY_TX,
    amountTo: "30", networkFee: "0.5", amountExpectedTo: "31",
    payoutAddress: RECIP };
  const ok = parseChangellyStatus("cl-1", [row]);
  assert.equal(ok.providerId, "cl-1");
  assert.equal(ok.evidenceSource, "provider_reported");
  assert.equal(ok.payoutAmount, 29.5); // gross amountTo minus networkFee
  assert.match(ok.payoutAmountSemantics, /net_of_network_fee/);
  assert.equal(parseChangellyStatus("cl-2", [row]), null); // wrong id
  assert.equal(parseChangellyStatus("cl-1", [{ ...row, id: undefined }]), null);
  assert.equal(parseChangellyStatus("cl-1", [{ ...row, id: "" }]), null);
  assert.equal(parseChangellyStatus("cl-1", [row, row]), null); // duplicate
  assert.equal(parseChangellyStatus("cl-1", []), null);
  assert.equal(parseChangellyStatus("", [row]), null);
  // Estimate never substituted; bad fee -> amount unknown, not guessed.
  assert.equal(parseChangellyStatus("cl-1",
    [{ ...row, amountTo: undefined }]).payoutAmount, null);
  assert.equal(parseChangellyStatus("cl-1",
    [{ ...row, networkFee: "-1" }]).payoutAmount, null);
  assert.equal(parseChangellyStatus("cl-1",
    [{ ...row, networkFee: "30" }]).payoutAmount, null);
  // A different exchange in the same array does not poison the bound row.
  assert.equal(parseChangellyStatus("cl-1",
    [{ ...row, id: "other" }, row]).payoutAmount, 29.5);
});

test("H3 changenow: id binding + amountTo only", () => {
  const d = { id: "cn-1", status: "finished", payoutHash: PAY_TX,
    amountTo: 29.5, expectedAmountTo: 31, payoutAddress: RECIP };
  const ok = parseChangeNowStatus("cn-1", d);
  assert.equal(ok.payoutAmount, 29.5);
  assert.equal(ok.evidenceSource, "provider_reported");
  assert.equal(parseChangeNowStatus("cn-2", d), null);
  assert.equal(parseChangeNowStatus("cn-1", { ...d, id: undefined }), null);
  assert.equal(parseChangeNowStatus("CN-1", d), null); // case-sensitive
  assert.equal(parseChangeNowStatus("cn-1",
    { ...d, amountTo: undefined }).payoutAmount, null); // no estimate fallback
});

test("H3 simpleswap: id binding + amount_to only", () => {
  const d = { id: "ss-1", status: "finished", tx_to: PAY_TX,
    amount_to: "29.5", address_to: RECIP, tx_refund: REF_TX,
    refund_amount: "0.01", user_refund_address: REFUND };
  const ok = parseSimpleSwapStatus("ss-1", d);
  assert.equal(ok.payoutAmount, 29.5);
  assert.equal(ok.refundHash, REF_TX);
  assert.equal(parseSimpleSwapStatus("ss-2", d), null);
  assert.equal(parseSimpleSwapStatus("ss-1", { ...d, id: null }), null);
  assert.equal(parseSimpleSwapStatus("ss-1",
    { ...d, amount_to: undefined }).payoutAmount, null);
});

test("H3 siblings stealthex/swapzone: id binding, no evidence claimed", () => {
  assert.equal(parseStealthExStatus("sx-1",
    { id: "sx-1", status: "finished", tx_to: PAY_TX }).txTo, PAY_TX);
  assert.equal(parseStealthExStatus("sx-1",
    { id: "sx-2", status: "finished", tx_to: PAY_TX }), null);
  assert.equal(parseStealthExStatus("sx-1", { status: "finished" }), null);
  assert.equal(parseSwapzoneStatus("sz-1",
    { id: "sz-1", status: "finished", hashOut: PAY_TX }).txTo, PAY_TX);
  assert.equal(parseSwapzoneStatus("sz-1",
    { transactionId: "sz-1", status: "finished", hashOut: PAY_TX }).txTo, PAY_TX);
  assert.equal(parseSwapzoneStatus("sz-1",
    { id: "sz-2", status: "finished", hashOut: PAY_TX }), null);
  assert.equal(parseSwapzoneStatus("sz-1",
    { id: "sz-1", transactionId: "sz-9", status: "finished" }), null);
  assert.equal(parseSwapzoneStatus("sz-1", { status: "finished" }), null);
});

test("H3 reconciliation: provider id mismatch/missing retains exposure", () => {
  const intent = { providerId: "ss-1", amount: 0.01, minReceived: 29,
    recipient: RECIP, refundAddress: REFUND, networkTo: "ERC20", networkFrom: "ETH" };
  const live = { status: "finished", txTo: PAY_TX, payoutAmount: 29.5, recipient: RECIP };
  assert.equal(providerSwapPayoutReconciliation(intent, live).reason,
    "provider_id_missing");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { ...live, providerId: "ss-2" }).reason, "provider_id_mismatch");
  const ok = providerSwapPayoutReconciliation(intent, { ...live, providerId: "ss-1" });
  assert.equal(ok.terminalState, "terminal_settled");
  assert.equal(ok.payoutProviderReported, true);
  assert.equal(ok.evidenceSource, "provider_reported");
  assert.equal(ok.onchainVerified, false);
  assert.equal(ok.evidence.source, "provider_reported");
  assert.equal(ok.evidence.address, RECIP); // reported, not intent copy
});

const evmIntent = { venue: "simpleswap", coinFrom: "ETH", networkFrom: "ETH",
  coinTo: "USDT", networkTo: "ERC20", amount: 0.01, minReceived: 29,
  recipient: RECIP, refundAddress: REFUND };
async function statusWith(live, verifyEvmTransfer) {
  const store = createMemoryProviderSwapStore();
  await store.put({ idempotencyKey: `${OWNER}:h3`, ownerWallet: OWNER,
    state: "created", providerId: "ss-1", depositAddress: REFUND,
    quoteExpiresAt: Date.now() + 60_000, fundedAmount: 0.01, ...evmIntent });
  return getProviderSwapStatus({ store,
    provider: { async status() { return live; } },
    idempotencyKey: "h3", providerId: "ss-1", ownerWallet: OWNER,
    verifyEvmTransfer });
}
const finishedLive = { status: "finished", providerId: "ss-1", txTo: PAY_TX,
  payoutAmount: 29.5, recipient: RECIP,
  evidenceSource: "provider_reported" };

test("H3 EVM payout: no verifier / failing verifier retains exposure", async () => {
  const noVerifier = await statusWith(finishedLive, undefined);
  assert.equal(noVerifier.intent.state, "created");
  assert.equal(noVerifier.terminal, false);
  assert.equal(noVerifier.payoutReason, "payout_onchain_unverified");
  assert.equal(noVerifier.payoutProviderReported, true);
  assert.equal(noVerifier.payoutVerified, false);
  assert.equal(noVerifier.evidenceSource, "provider_reported");

  const failing = await statusWith(finishedLive,
    async () => ({ ok: false, reason: "onchain_recipient_mismatch" }));
  assert.equal(failing.intent.state, "created");
  assert.equal(failing.payoutReason, "onchain_recipient_mismatch");

  const throwing = await statusWith(finishedLive,
    async () => { throw new Error("rpc down"); });
  assert.equal(throwing.intent.state, "created");
  assert.equal(throwing.payoutReason, "payout_onchain_lookup_failed");
});

test("H3 EVM payout: on-chain proof closes, labelled verified", async () => {
  let seen = null;
  const ok = await statusWith(finishedLive, async (args) => {
    seen = args;
    return { ok: true, amountRaw: "29500000", confirmations: 5 };
  });
  assert.equal(ok.intent.state, "terminal_settled");
  assert.equal(ok.payoutVerified, true);
  assert.equal(ok.onchainVerified, true);
  assert.equal(ok.settlementEvidence.onchainVerified, true);
  assert.equal(ok.settlementEvidence.source, "provider_reported");
  assert.equal(seen.kind, "payout");
  assert.equal(seen.txHash, PAY_TX);
  assert.equal(seen.recipient, RECIP);
  assert.equal(seen.minAmount, 29); // signed floor, not provider amount
  assert.equal(seen.identity.contractAddress.toLowerCase(), USDT.toLowerCase());
  assert.equal(seen.identity.decimals, 6);
});

test("H3 EVM refund: on-chain proof required too", async () => {
  const refundLive = { status: "refunded", providerId: "ss-1",
    refundHash: REF_TX, refundAmount: 0.01, refundAddress: REFUND,
    providerReportedFundedAmount: 0.01 };
  const noVerifier = await statusWith(refundLive, undefined);
  assert.equal(noVerifier.intent.state, "created");
  assert.equal(noVerifier.payoutReason, "refund_onchain_unverified");
  assert.equal(noVerifier.refundProviderReported, true);
  assert.equal(noVerifier.refundVerified, false);
  const ok = await statusWith(refundLive,
    async (args) => ({ ok: args.kind === "refund" && args.minAmount === 0.01,
      amountRaw: "10000000000000000", confirmations: 3 }));
  assert.equal(ok.intent.state, "terminal_failed");
  assert.equal(ok.refundVerified, true);
});

test("H3 unbound live status: unknown, funding blocked, no close", async () => {
  const wrong = await statusWith({ ...finishedLive, providerId: "ss-2" },
    async () => ({ ok: true }));
  assert.equal(wrong.providerStatus, "unknown");
  assert.equal(wrong.intent.state, "created");
  assert.equal(wrong.payoutReason, "provider_id_mismatch");
  assert.equal(wrong.funding.allowed, false);
  const waiting = await statusWith(
    { status: "waiting", providerId: "ss-2" }, undefined);
  assert.equal(waiting.providerStatus, "unknown");
  assert.equal(waiting.funding.allowed, false);
});

test("H3/T2b B3 non-EVM provider word never terminal-closes", async () => {
  const store = createMemoryProviderSwapStore();
  await store.put({ idempotencyKey: `${OWNER}:sol`, ownerWallet: OWNER,
    state: "created", providerId: "ss-9", depositAddress: "11111111111111111111111111111111",
    venue: "simpleswap", coinFrom: "BTC", networkFrom: "BTC",
    coinTo: "SOL", networkTo: "SOL", amount: 0.001, minReceived: 1,
    recipient: "11111111111111111111111111111111",
    refundAddress: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
    quoteExpiresAt: Date.now() + 60_000 });
  const r = await getProviderSwapStatus({ store,
    provider: { async status() { return { status: "finished", providerId: "ss-9",
      txTo: "A".repeat(64), payoutAmount: 1.5,
      recipient: "11111111111111111111111111111111" }; } },
    idempotencyKey: "sol", providerId: "ss-9", ownerWallet: OWNER });
  assert.equal(r.intent.state, "created");
  assert.equal(r.terminal, false);
  assert.equal(r.exposureOpen, true);
  assert.equal(r.payoutReason, "non_evm_terminal_unverified");
  assert.equal(r.payoutVerified, false);
  assert.equal(r.onchainVerified, false);
  assert.equal(r.evidenceSource, "provider_reported");
});

// ─── Pure EVM evaluator shapes ──────────────────────────────────────────────
const receipt = (over = {}) => ({ transactionHash: PAY_TX, status: "success",
  blockNumber: 100n, logs: [], ...over });
const transferLog = (to, amountRaw, token = USDT) => ({
  address: token,
  topics: [ERC20_TRANSFER_TOPIC,
    "0x" + "0".repeat(24) + REFUND.slice(2),
    "0x" + "0".repeat(24) + to.slice(2).toLowerCase()],
  data: "0x" + amountRaw.toString(16).padStart(64, "0"),
});

test("H3 EVM evaluator: native payout pass/fail shapes", () => {
  const baseArgs = { txHash: PAY_TX, latestBlockNumber: 105n,
    recipient: RECIP, tokenAddress: null,
    minAmountRaw: decimalToRawCeil(0.01, 18) };
  const tx = { hash: PAY_TX, to: RECIP, value: 10n ** 16n };
  assert.equal(evaluateEvmTransferEvidence(
    { ...baseArgs, tx, receipt: receipt() }).ok, true);
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs,
    tx: { ...tx, to: REFUND }, receipt: receipt() }).reason,
    "onchain_recipient_mismatch");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs,
    tx: { ...tx, value: 10n ** 15n }, receipt: receipt() }).reason,
    "onchain_amount_below_minimum");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt({ status: "reverted" }) }).reason,
    "onchain_receipt_not_success");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt({ transactionHash: REF_TX }) }).reason,
    "onchain_tx_hash_mismatch");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt(), latestBlockNumber: 101n }).reason,
    "onchain_insufficient_confirmations");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs,
    tx: null, receipt: receipt() }).reason, "onchain_tx_or_receipt_missing");
});

test("H3 EVM evaluator: ERC20 transfer pass/fail shapes", () => {
  const baseArgs = { txHash: PAY_TX, latestBlockNumber: 110n,
    recipient: RECIP, tokenAddress: USDT,
    minAmountRaw: decimalToRawCeil(29, 6) };
  const tx = { hash: PAY_TX, to: USDT, value: 0n };
  const ok = evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt({ logs: [transferLog(RECIP, 29_500_000n)] }) });
  assert.equal(ok.ok, true);
  assert.equal(ok.amountRaw, "29500000");
  // Split transfers in one tx sum.
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt({ logs: [transferLog(RECIP, 20_000_000n),
      transferLog(RECIP, 9_500_000n)] }) }).ok, true);
  // Wrong recipient, fake token contract, below floor, no log: fail.
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt({ logs: [transferLog(REFUND, 29_500_000n)] }) }).reason,
    "onchain_transfer_log_missing");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt({ logs: [transferLog(RECIP, 29_500_000n,
      "0x000000000000000000000000000000000000dead")] }) }).reason,
    "onchain_transfer_log_missing");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt({ logs: [transferLog(RECIP, 28_000_000n)] }) }).reason,
    "onchain_amount_below_minimum");
  assert.equal(evaluateEvmTransferEvidence({ ...baseArgs, tx,
    receipt: receipt() }).reason, "onchain_transfer_log_missing");
});

test("H3 decimalToRawCeil: exact, ceil, invalid", () => {
  assert.equal(decimalToRawCeil(29.5, 6), 29_500_000n);
  assert.equal(decimalToRawCeil("0.0000001", 6), 1n); // ceil, never 0 floor
  assert.equal(decimalToRawCeil("1e-7", 6), 1n);
  assert.equal(decimalToRawCeil(-1, 6), null);
  assert.equal(decimalToRawCeil("abc", 6), null);
  assert.equal(decimalToRawCeil(1, -1), null);
});

test("H3 wiring guards: clients parse-bound, route exposes label, tracker honest", () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
  for (const [file, parser] of [
    ["../src/lib/changelly.ts", "parseChangellyStatus"],
    ["../src/lib/changenow.ts", "parseChangeNowStatus"],
    ["../src/lib/simpleswap.ts", "parseSimpleSwapStatus"],
    ["../src/lib/stealthex.ts", "parseStealthExStatus"],
    ["../src/lib/swapzone.ts", "parseSwapzoneStatus"],
  ]) assert.ok(read(file).includes(parser), file);
  const route = read("../src/routes/letsexchange.ts");
  assert.ok(route.includes("verifyEvmTransfer: verifyProviderEvmTransfer"));
  assert.ok(route.includes("evidence_source"));
  assert.ok(route.includes("onchain_verified"));
  assert.ok(route.includes("settlement_evidence"));
  const tracker = read("../src/routes/tradeExecution.ts");
  assert.ok(!tracker.includes('title: "Provider reports the exchange finished", status: "verified"'));
  assert.ok(!tracker.includes('title: "Provider reports a refund", status: "verified"'));
  assert.ok(tracker.includes("result?.refundHash"));
  const verify = read("../src/lib/providerEvmVerify.ts");
  assert.ok(verify.includes("getChainId() !== 1"));
  assert.ok(verify.includes("evaluateEvmTransferEvidence"));
});
