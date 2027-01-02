import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerSwapExecutionDecision } from "../src/lib/spotTradingFlags.mjs";
import { changeNowKeySource, providerSwapPreflight,
  providerSwapJournalSchemaDiagnostic, PROVIDER_SWAP_JOURNAL_COLUMNS,
  PROVIDER_SWAP_JOURNAL_COLUMN_TYPES }
  from "../src/lib/providerSwapPreflight.mjs";
import {
  validateProviderSwapRequest, validateProviderSwapEnvelope,
  createProviderSwap, createMemoryProviderSwapStore,
  getProviderSwapStatus, sameImmutableIntent, providerAddressEqual,
  providerSwapPayoutReconciliation, providerAssetIdentityString,
} from "../src/lib/providerSwapExecution.mjs";

const NOW = 1_800_000_000_000;
const EVM = "0x1111111111111111111111111111111111111111";
const EVM2 = "0x2222222222222222222222222222222222222222";
const fullEnv = {
  PROVIDER_SWAP_EXECUTION_ENABLED: "true", TRADING_KILL_SWITCH: "false",
  NODE_ENV: "production", BUILD_COMMIT_SHA: "82edc81",
  PROVIDER_SWAP_WALLET_ALLOWLIST: EVM,
  PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ERC20",
  SIMPLESWAP_API_KEY: "present-name-only",
};

test("PS-ENV-01/03 gate: production + enforced preflight, fail-closed", () => {
  // H2: env-ready alone is not authorisation; verified journal schema
  // (incl. migration 0013) is additionally required.
  assert.equal(providerSwapExecutionDecision(fullEnv).code,
    "PROVIDER_SWAP_SCHEMA_UNVERIFIED");
  const readySchema = providerSwapJournalSchemaDiagnostic(
    PROVIDER_SWAP_JOURNAL_COLUMNS.map((c) => ({ column_name: c,
      data_type: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c],
      numeric_precision: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c] === "numeric" ? 36 : null,
      numeric_scale: PROVIDER_SWAP_JOURNAL_COLUMN_TYPES[c] === "numeric" ? 18 : null })),
    [{ indexname: "provider_swap_intents_idempotency_idx",
       indexdef: "CREATE UNIQUE INDEX x ON public.provider_swap_intents USING btree (idempotency_key)" },
     { indexname: "provider_swap_intents_settlement_tx_uidx", indexdef: "CREATE UNIQUE INDEX provider_swap_intents_settlement_tx_uidx ON public.provider_swap_intents USING btree (regexp_replace(lower(coalesce(payout_tx, refund_tx)), '^0x', '')) WHERE coalesce(payout_tx, refund_tx) IS NOT NULL" }]);
  assert.equal(readySchema.schemaReady, true);
  assert.equal(providerSwapExecutionDecision(fullEnv, readySchema).allowed, true);
  for (const env of [
    { ...fullEnv, NODE_ENV: "development" },
    { ...fullEnv, NODE_ENV: undefined },
    { ...fullEnv, NODE_ENV: "Production" },
    { ...fullEnv, BUILD_COMMIT_SHA: undefined },
    { ...fullEnv, PROVIDER_SWAP_WALLET_ALLOWLIST: undefined },
    { ...fullEnv, PROVIDER_SWAP_ROUTE_ALLOWLIST: undefined },
    { ...fullEnv, SIMPLESWAP_API_KEY: undefined },
    { ...fullEnv, PROVIDER_SWAP_EXECUTION_ENABLED: "false" },
  ]) assert.equal(providerSwapExecutionDecision(env).allowed, false, JSON.stringify(env));
  assert.equal(providerSwapExecutionDecision(
    { ...fullEnv, NODE_ENV: "development" }).code,
    "PROVIDER_SWAP_ENVIRONMENT_MISMATCH");
  const blocked = providerSwapExecutionDecision(
    { ...fullEnv, SIMPLESWAP_API_KEY: undefined });
  assert.equal(blocked.code, "PROVIDER_SWAP_PREFLIGHT_BLOCKED");
  assert.ok(blocked.blockers.some((b) => b.startsWith("SIMPLESWAP_API_KEY:")));
});

test("PS-ENV-02 ChangeNOW env-only, no DB credential fallback", () => {
  assert.equal(changeNowKeySource({}), "missing");
  const src = readFileSync(new URL("../src/lib/changenow.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /platformSettingsTable|decryptPlatformSecret|changenow_api_key/);
  const pf = providerSwapPreflight({ ...fullEnv,
    PROVIDER_SWAP_ROUTE_ALLOWLIST: "changenow:ETH/ETH>USDT/ERC20" });
  assert.equal(pf.envReadyToEnable, false);
  assert.ok(pf.blockers.some((b) => b.startsWith("CHANGENOW_API_KEY:")));
});

const assetFrom = providerAssetIdentityString("simpleswap", "ETH", "ETH");
const assetTo = providerAssetIdentityString("simpleswap", "USDT", "ERC20");
const valuation = { assetIdentity: assetFrom, priceId: "ethereum",
  priceUsd: 2500, observedAt: NOW, source: "coingecko:ethereum", nominal: false };

test("PS-B1-01 batch-one enforced in envelope + create, env cannot widen", async () => {
  // Out-of-batch USDT->USDC, even with env route allowlist naming it.
  const req = { venue: "simpleswap", coinFrom: "USDT", networkFrom: "ERC20",
    coinTo: "USDC", networkTo: "ERC20", amount: 10, recipient: EVM,
    refundAddress: EVM2, ownerWallet: EVM,
    idempotencyKey: "batch1-key-1234567890", minReceived: 9.9 };
  const v = validateProviderSwapRequest(req, NOW).value;
  const env = validateProviderSwapEnvelope({ value: v,
    valuation: { ...valuation,
      assetIdentity: providerAssetIdentityString("simpleswap", "USDT", "ERC20"),
      priceId: "tether", priceUsd: 1, source: "coingecko:tether" },
    env: { PROVIDER_SWAP_WALLET_ALLOWLIST: EVM,
      PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:USDT/ERC20>USDC/ERC20" },
    now: NOW });
  assert.equal(env.code, "PROVIDER_SWAP_PAIR_NOT_BATCH1");
  let providerCalls = 0;
  const created = await createProviderSwap({ gate: { allowed: true },
    store: createMemoryProviderSwapStore(),
    provider: { async create() { providerCalls++; throw new Error("must not call"); } },
    value: { ...v, journalKey: `${EVM}:${req.idempotencyKey}`,
      estimatedOutput: 10, minReceived: 9.9, quoteExpiresAt: NOW + 60_000 },
    now: NOW });
  assert.equal(created.code, "PROVIDER_SWAP_PAIR_NOT_BATCH1");
  assert.equal(providerCalls, 0);
});

test("case-sensitive address identity: SOL mutation conflicts, EVM case ok", () => {
  const sol = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const mutated = sol.replace("K", "k");
  assert.equal(providerAddressEqual(sol, mutated, "SOL"), false);
  assert.equal(providerAddressEqual(EVM.toUpperCase().replace("0X", "0x"), EVM, "ERC20"), true);
  const existing = { ownerWallet: EVM, venue: "simpleswap", coinFrom: "ETH",
    networkFrom: "ETH", coinTo: "SOL", networkTo: "SOL", amount: 0.01,
    recipient: sol, refundAddress: EVM2, assetFrom, assetTo: null,
    minReceived: 1 };
  assert.equal(sameImmutableIntent(existing,
    { ...existing, recipient: mutated }), false);
  assert.equal(sameImmutableIntent(existing, { ...existing }), true);
});

test("PS-PAY-01 status alone never settles; payout evidence required", async () => {
  const intent = { minReceived: 29, recipient: EVM, networkTo: "ETH" };
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished" }).terminalState, null);
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", payoutAmount: 28 }).reason,
    "payout_below_min_received");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "finished", txTo: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", payoutAmount: 29.5, recipient: EVM }).terminalState,
    "terminal_settled");
  assert.equal(providerSwapPayoutReconciliation(intent,
    { status: "refunded" }).terminalState, null);
  // End-to-end: finished without tx retains exposure, funding blocked.
  const store = createMemoryProviderSwapStore();
  await store.put({ idempotencyKey: `${EVM}:pay-key-1234567890`,
    ownerWallet: EVM, state: "created", providerId: "ss-1",
    depositAddress: EVM2, quoteExpiresAt: NOW + 60_000, minReceived: 29,
    venue: "simpleswap", coinFrom: "ETH", coinTo: "ETH", networkFrom: "ETH",
    recipient: EVM, networkTo: "ETH" });
  const noTx = await getProviderSwapStatus({ store,
    provider: { async status() { return { status: "finished", providerId: "ss-1" }; } },
    idempotencyKey: "pay-key-1234567890", providerId: "ss-1", ownerWallet: EVM });
  assert.equal(noTx.intent.state, "created");
  assert.equal(noTx.terminal, false);
  assert.equal(noTx.payoutVerified, false);
  assert.equal(noTx.funding.allowed, false);
  const noAmount = await getProviderSwapStatus({ store,
    provider: { async status() { return { status: "finished", providerId: "ss-1", txTo: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }; } },
    idempotencyKey: "pay-key-1234567890", providerId: "ss-1", ownerWallet: EVM });
  assert.equal(noAmount.intent.state, "created"); // PS-PAY-02 amount mandatory
  assert.equal(noAmount.payoutReason, "payout_amount_missing");
  const withTx = await getProviderSwapStatus({ store,
    provider: { async status() { return { status: "finished", providerId: "ss-1", txTo: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", payoutAmount: 29.5, recipient: EVM }; } },
    idempotencyKey: "pay-key-1234567890", providerId: "ss-1", ownerWallet: EVM,
    verifyEvmTransfer: async () => ({ ok: true, amountRaw: "29500000000000000000", confirmations: 4 }) });
  assert.equal(withTx.intent.state, "terminal_settled");
  assert.equal(withTx.payoutVerified, true);
});
