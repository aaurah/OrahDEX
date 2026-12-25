import test from "node:test";
import assert from "node:assert/strict";
import {
  createProviderSwapIntent,
  getProviderSwapIntent,
  mayReconcileProviderSwap,
  mayRetryProviderSwap,
  maySubmitProviderSwap,
  providerSwapExecutionDecision,
  sanitizeProviderSwapEventData,
  transitionProviderSwapIntent,
  transitionProviderSwapIntentRecord,
  validateProviderSwapIntent,
} from "../src/lib/providerSwapIntent.mjs";

const EVM_ADDRESS = "0x1111111111111111111111111111111111111111";
const BSV_ADDRESS = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";

function validIntent(overrides = {}) {
  return {
    idempotencyKey: "swap-intent-0001",
    ownerWalletAddress: EVM_ADDRESS,
    walletNetwork: "evm",
    providerId: "letsexchange",
    quoteReference: "provider-quote-1",
    fromAssetId: "eip155:1/native:ETH",
    toAssetId: "bsv:mainnet/native:BSV",
    fromTicker: "eth",
    toTicker: "bsv",
    fromNetwork: "eip155:1",
    toNetwork: "bsv:mainnet",
    fromAmountAtomic: "1000000000000000000",
    toAmountAtomic: "250000000",
    quoteExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    recipientNetwork: "bsv:mainnet",
    recipientAddress: BSV_ADDRESS,
    refundNetwork: "eip155:1",
    refundAddress: EVM_ADDRESS,
    authorizationProofHash: "a".repeat(64),
    ...overrides,
  };
}

class MemoryPool {
  intent = null;
  events = [];

  async connect() {
    return {
      query: async (text, params = []) => {
        const sql = text.replace(/\s+/g, " ").trim();
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
        if (sql.startsWith("SELECT * FROM provider_swap_intents WHERE idempotency_key = $1")) {
          return { rows: this.intent?.idempotency_key === params[0] ? [{ ...this.intent }] : [] };
        }
        if (sql.startsWith("INSERT INTO provider_swap_intents")) {
          if (!this.intent) {
            const [
              idempotency_key, request_fingerprint, owner_wallet_address, wallet_network,
              provider_id, quote_reference, from_asset_id, to_asset_id, from_ticker, to_ticker,
              from_network, to_network, from_amount_atomic, to_amount_atomic, quote_expires_at,
              recipient_network, recipient_address, refund_network, refund_address,
              authorization_proof_hash,
            ] = params;
            this.intent = {
              idempotency_key, request_fingerprint, owner_wallet_address, wallet_network,
              provider_id, quote_reference, from_asset_id, to_asset_id, from_ticker, to_ticker,
              from_network, to_network, from_amount_atomic, to_amount_atomic, quote_expires_at,
              recipient_network, recipient_address, refund_network, refund_address,
              authorization_proof_hash, state: "authorized", provider_order_id: null,
              provider_status: null, commit_unknown_at: null, version: 0,
            };
          }
          return { rows: [] };
        }
        if (sql.startsWith("INSERT INTO provider_swap_intent_events")) {
          this.events.push(params);
          return { rows: [] };
        }
        if (sql.startsWith("SELECT state, version FROM provider_swap_intents")) {
          return {
            rows: this.intent?.idempotency_key === params[0]
              ? [{ state: this.intent.state, version: this.intent.version }]
              : [],
          };
        }
        if (sql.startsWith("UPDATE provider_swap_intents")) {
          const [
            idempotencyKey, state, providerOrderId, providerStatus,
            depositAddress, depositExtraId, version,
          ] = params;
          if (!this.intent || this.intent.idempotency_key !== idempotencyKey || this.intent.version !== version) {
            return { rows: [] };
          }
          this.intent.state = state;
          this.intent.provider_order_id ??= providerOrderId;
          this.intent.provider_status ??= providerStatus;
          this.intent.deposit_address ??= depositAddress;
          this.intent.deposit_extra_id ??= depositExtraId;
          this.intent.commit_unknown_at = state === "commit_unknown" ? "now" : this.intent.commit_unknown_at;
          this.intent.version += 1;
          return { rows: [{ ...this.intent }] };
        }
        throw new Error(`Unexpected test SQL: ${sql}`);
      },
      release() {},
    };
  }

  async query(text, params = []) {
    assert.match(text, /wallet_network = 'evm'/);
    assert.match(text, /owner_wallet_address = \$2/);
    const found = this.intent?.idempotency_key === params[0] ? this.intent : null;
    const ownerMatches = found && (
      found.wallet_network === "evm"
        ? found.owner_wallet_address.toLowerCase() === String(params[1]).toLowerCase()
        : found.owner_wallet_address === params[1]
    );
    return { rows: ownerMatches ? [{ ...found }] : [] };
  }
}

test("provider execution remains quote-only with exact route-specific reasons", () => {
  for (const providerId of ["letsexchange", "simpleswap", "changenow", "stealthex", "changelly", "swapzone"]) {
    const decision = providerSwapExecutionDecision({
      providerId,
      from: "ETH",
      to: "BSV",
      fromNetwork: "eip155:1",
      toNetwork: "bsv:mainnet",
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.orderCreated, false);
    assert.equal(decision.executionStatus, "quote_only");
    assert.match(decision.error, /ETH \(eip155:1\) → BSV \(bsv:mainnet\)/);
    assert.match(decision.error, /No provider order or deposit address will be created/);
  }

  const incomplete = providerSwapExecutionDecision({ providerId: "letsexchange", from: "ETH" });
  assert.equal(incomplete.code, "PROVIDER_ROUTE_IDENTITY_INCOMPLETE");
  assert.equal(providerSwapExecutionDecision({ providerId: "unknown" }).code, "PROVIDER_ROUTE_UNSUPPORTED");
});

test("intent validation binds exact networks, recipient/refund, proof, and unexpired quote", () => {
  const valid = validateProviderSwapIntent(validIntent());
  assert.equal(valid.fromNetwork, "eip155:1");
  assert.equal(valid.toNetwork, "bsv:mainnet");
  assert.throws(() => validateProviderSwapIntent(validIntent({ quoteExpiresAt: new Date(0).toISOString() })), /expired/);
  assert.throws(() => validateProviderSwapIntent(validIntent({ recipientNetwork: "eip155:1" })), /networks must match/);
  assert.throws(() => validateProviderSwapIntent(validIntent({ recipientAddress: EVM_ADDRESS })), /address format/);
  assert.throws(() => validateProviderSwapIntent(validIntent({ authorizationProofHash: "not-a-proof" })), /authorization proof/);
  assert.throws(() => validateProviderSwapIntent(validIntent({ fromAmountAtomic: "1.2" })), /base-10 integer/);
});

test("intent state machine never retries a provider submission after an ambiguous result", () => {
  assert.equal(maySubmitProviderSwap("authorized"), true);
  assert.equal(maySubmitProviderSwap("submitting"), false);
  assert.equal(mayRetryProviderSwap("failed"), false);
  assert.equal(mayReconcileProviderSwap("commit_unknown"), true);
  assert.equal(mayReconcileProviderSwap("failed"), false);
  assert.equal(transitionProviderSwapIntent("submitting", "submission_ambiguous"), "commit_unknown");
  assert.equal(transitionProviderSwapIntent("commit_unknown", "order_reconciled"), "awaiting_deposit");
  assert.throws(() => transitionProviderSwapIntent("commit_unknown", "submission_started"), /Invalid provider swap transition/);
  assert.equal(transitionProviderSwapIntent("deposit_detected", "refund_started"), "refund_pending");
  assert.equal(transitionProviderSwapIntent("refund_pending", "refund_confirmed"), "refunded");
  assert.throws(() => transitionProviderSwapIntent("refunded", "refund_started"), /Invalid provider swap transition/);
});

test("intent creation is idempotent and transitions preserve an append-only event trail", async () => {
  const pool = new MemoryPool();
  const input = validIntent();
  const first = await createProviderSwapIntent(pool, input);
  const repeated = await createProviderSwapIntent(pool, input);
  assert.equal(first.state, "authorized");
  assert.equal(repeated.idempotency_key, input.idempotencyKey);
  assert.equal(pool.events.length, 1);
  await assert.rejects(
    createProviderSwapIntent(pool, { ...input, recipientAddress: "1BitcoinEaterAddressDontSendf59kuE" }),
    /already used for different swap details/,
  );

  const submitting = await transitionProviderSwapIntentRecord(pool, input.idempotencyKey, "submission_started");
  assert.equal(submitting.state, "submitting");
  const unknown = await transitionProviderSwapIntentRecord(pool, input.idempotencyKey, "submission_ambiguous");
  assert.equal(unknown.state, "commit_unknown");
  assert.equal(unknown.commit_unknown_at, "now");
  const recovered = await transitionProviderSwapIntentRecord(pool, input.idempotencyKey, "order_reconciled", {
    provider_order_id: "provider-order-1",
    provider_status: "waiting",
    deposit_address: BSV_ADDRESS,
    deposit_extra_id: "memo-7",
    authorization_token: "must-not-be-stored",
  });
  assert.equal(recovered.state, "awaiting_deposit");
  assert.equal(recovered.provider_order_id, "provider-order-1");
  assert.equal(recovered.deposit_address, BSV_ADDRESS);
  assert.equal(recovered.deposit_extra_id, "memo-7");
  assert.equal(pool.events.length, 4);
  assert.doesNotMatch(JSON.stringify(pool.events), /must-not-be-stored/);
});

test("status lookup is scoped to the owner with network-appropriate address matching", async () => {
  const pool = new MemoryPool();
  await createProviderSwapIntent(pool, validIntent());
  assert.ok(await getProviderSwapIntent(pool, "swap-intent-0001", EVM_ADDRESS.toUpperCase()));
  assert.equal(await getProviderSwapIntent(pool, "swap-intent-0001", "0x2222222222222222222222222222222222222222"), null);

  pool.intent.wallet_network = "bsv";
  pool.intent.owner_wallet_address = BSV_ADDRESS;
  assert.equal(await getProviderSwapIntent(pool, "swap-intent-0001", BSV_ADDRESS.toLowerCase()), null);
  assert.ok(await getProviderSwapIntent(pool, "swap-intent-0001", BSV_ADDRESS));
});

test("provider event data uses an explicit allowlist", () => {
  assert.deepEqual(
    sanitizeProviderSwapEventData({
      provider_order_id: "order-1",
      provider_status: "waiting",
      deposit_address: BSV_ADDRESS,
      private_key: "never",
      api_key: "never",
      arbitrary: "never",
    }),
    { provider_order_id: "order-1", provider_status: "waiting", deposit_address: BSV_ADDRESS },
  );
});
