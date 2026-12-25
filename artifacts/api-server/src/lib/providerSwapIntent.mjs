import { createHash } from "node:crypto";

export const PROVIDER_SWAP_PROVIDERS = Object.freeze([
  "letsexchange",
  "simpleswap",
  "changenow",
  "stealthex",
  "changelly",
  "swapzone",
]);

export const PROVIDER_SWAP_STATES = Object.freeze([
  "authorized",
  "submitting",
  "awaiting_deposit",
  "commit_unknown",
  "deposit_detected",
  "confirming",
  "payout_pending",
  "refund_pending",
  "completed",
  "refunded",
  "failed",
]);

const PROVIDER_NAMES = Object.freeze({
  letsexchange: "LetsExchange",
  simpleswap: "SimpleSwap",
  changenow: "ChangeNOW",
  stealthex: "StealthEX",
  changelly: "Changelly",
  swapzone: "Swapzone",
});

const TRANSITIONS = Object.freeze({
  authorized: {
    submission_started: "submitting",
    provider_rejected: "failed",
  },
  submitting: {
    order_created: "awaiting_deposit",
    submission_ambiguous: "commit_unknown",
    provider_rejected: "failed",
  },
  commit_unknown: {
    order_reconciled: "awaiting_deposit",
    absence_confirmed: "failed",
  },
  awaiting_deposit: {
    deposit_detected: "deposit_detected",
    provider_failed: "failed",
  },
  deposit_detected: {
    deposit_confirmed: "confirming",
    refund_started: "refund_pending",
    provider_failed: "failed",
  },
  confirming: {
    payout_started: "payout_pending",
    refund_started: "refund_pending",
    provider_failed: "failed",
  },
  payout_pending: {
    payout_confirmed: "completed",
    refund_started: "refund_pending",
    provider_failed: "failed",
  },
  refund_pending: {
    refund_confirmed: "refunded",
    provider_failed: "failed",
  },
  completed: {},
  refunded: {},
  failed: {},
});

const EVENT_FIELDS = new Set([
  "provider_order_id",
  "provider_status",
  "deposit_address",
  "deposit_extra_id",
  "deposit_tx_id",
  "payout_tx_id",
  "refund_tx_id",
  "reconciliation_reference",
]);

const PROVIDER_REASONS = Object.freeze({
  letsexchange: "The integrated route has no verified provider idempotency or lost-response lookup.",
  simpleswap: "The integrated create route has no verified client reference for recovering a lost response.",
  changenow: "The integrated adapter does not bind both selected networks and cannot safely recover an unreturned order ID.",
  stealthex: "The integrated adapter does not bind both selected networks or a recoverable client reference.",
  changelly: "The provider does not document a client reference for locating a create request whose response was lost.",
  swapzone: "The integrated aggregator route has no verified idempotent create and exact-route recovery path.",
});

const ADDRESS_VALIDATORS = [
  { network: /^eip155:\d+$/, address: /^0x[0-9a-f]{40}$/i },
  { network: /^bsv:mainnet$/, address: /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/ },
  { network: /^bip122:/, address: /^(?:[13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[ac-hj-np-z02-9]{11,71})$/i },
  { network: /^solana:/, address: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ },
  { network: /^tron:mainnet$/, address: /^T[1-9A-HJ-NP-Za-km-z]{33}$/ },
];

function cleanText(value, maxLength = 128) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function routeFields(input = {}) {
  return {
    providerId: cleanText(input.providerId ?? input.provider ?? input.best_venue ?? input.externalVenue, 32).toLowerCase(),
    fromSymbol: cleanText(input.fromSymbol ?? input.from ?? input.coin_from ?? input.assetIn ?? input.coinToSpend, 32).toUpperCase(),
    toSymbol: cleanText(input.toSymbol ?? input.to ?? input.coin_to ?? input.assetOut ?? input.coinToBuy, 32).toUpperCase(),
    fromNetwork: cleanText(input.fromNetwork ?? input.network_from ?? input.networkFrom, 64),
    toNetwork: cleanText(input.toNetwork ?? input.network_to ?? input.networkTo, 64),
    fromTicker: cleanText(input.fromTicker ?? input.provider_ticker_from, 64).toLowerCase(),
    toTicker: cleanText(input.toTicker ?? input.provider_ticker_to, 64).toLowerCase(),
  };
}

export function providerSwapExecutionDecision(input = {}) {
  const route = routeFields(input);
  const providerSupported = PROVIDER_SWAP_PROVIDERS.includes(route.providerId);
  const exactIdentityPresent = Boolean(
    route.fromSymbol && route.toSymbol && route.fromNetwork && route.toNetwork,
  );
  const response = {
    allowed: false,
    code: providerSupported ? "ROUTE_EXECUTION_NOT_VERIFIED" : "PROVIDER_ROUTE_UNSUPPORTED",
    orderCreated: false,
    retrySafe: true,
    executionStatus: "quote_only",
    route: {
      providerId: providerSupported ? route.providerId : null,
      from: route.fromSymbol || null,
      fromNetwork: route.fromNetwork || null,
      fromTicker: route.fromTicker || null,
      to: route.toSymbol || null,
      toNetwork: route.toNetwork || null,
      toTicker: route.toTicker || null,
    },
  };

  if (!providerSupported) {
    response.error = "This provider route is not approved for execution. Estimates are comparison-only; no provider order or deposit address will be created.";
    return response;
  }
  if (!exactIdentityPresent) {
    response.code = "PROVIDER_ROUTE_IDENTITY_INCOMPLETE";
    response.error = `${PROVIDER_NAMES[route.providerId]} is quote-only until both exact asset networks are selected. No provider order or deposit address will be created.`;
    return response;
  }

  const reason = PROVIDER_REASONS[route.providerId];
  response.error = `${route.fromSymbol} (${route.fromNetwork}) → ${route.toSymbol} (${route.toNetwork}) via ${PROVIDER_NAMES[route.providerId]} is quote-only. ${reason} No provider order or deposit address will be created.`;
  response.reason = reason;
  return response;
}

export function providerSwapIntentFingerprint(input) {
  const fields = [
    input.idempotencyKey,
    input.ownerWalletAddress,
    input.walletNetwork,
    input.providerId,
    input.quoteReference,
    input.fromAssetId,
    input.toAssetId,
    input.fromTicker,
    input.toTicker,
    input.fromNetwork,
    input.toNetwork,
    input.fromAmountAtomic,
    input.toAmountAtomic,
    input.quoteExpiresAt,
    input.recipientNetwork,
    input.recipientAddress,
    input.refundNetwork,
    input.refundAddress,
    input.authorizationProofHash,
  ];
  return createHash("sha256").update(fields.map((v) => String(v ?? "")).join("\n")).digest("hex");
}

export function validateProviderSwapIntent(input) {
  const idempotencyKey = cleanText(input?.idempotencyKey, 128);
  if (!/^[A-Za-z0-9:_-]{8,128}$/.test(idempotencyKey)) {
    throw new Error("Idempotency key must be 8–128 URL-safe characters.");
  }
  const providerId = cleanText(input?.providerId, 32).toLowerCase();
  if (!PROVIDER_SWAP_PROVIDERS.includes(providerId)) throw new Error("Provider is not supported.");
  const walletNetwork = cleanText(input?.walletNetwork, 16).toLowerCase();
  if (!["evm", "bsv", "sol"].includes(walletNetwork)) throw new Error("Wallet signing is not supported for this network.");

  const textFields = [
    ["ownerWalletAddress", 200],
    ["quoteReference", 256],
    ["fromAssetId", 256],
    ["toAssetId", 256],
    ["fromTicker", 64],
    ["toTicker", 64],
    ["fromNetwork", 64],
    ["toNetwork", 64],
    ["recipientNetwork", 128],
    ["recipientAddress", 200],
    ["refundNetwork", 128],
    ["refundAddress", 200],
  ];
  const normalized = { idempotencyKey, providerId, walletNetwork };
  for (const [key, maxLength] of textFields) {
    const value = cleanText(input?.[key], maxLength);
    if (!value || /\s/.test(value)) throw new Error(`${key} is required and must not contain whitespace.`);
    normalized[key] = value;
  }
  if (!/^0x[0-9a-f]{40}$/i.test(normalized.ownerWalletAddress)
    && walletNetwork === "evm") throw new Error("EVM wallet address is invalid.");
  if (walletNetwork === "bsv" && !/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(normalized.ownerWalletAddress)) {
    throw new Error("BSV wallet address is invalid.");
  }
  if (walletNetwork === "sol" && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(normalized.ownerWalletAddress)) {
    throw new Error("Solana wallet address is invalid.");
  }
  if (normalized.fromAssetId === normalized.toAssetId) throw new Error("Swap assets must be different.");
  for (const key of ["fromAmountAtomic", "toAmountAtomic"]) {
    const value = cleanText(input?.[key], 78);
    if (!/^[1-9]\d{0,77}$/.test(value)) throw new Error(`${key} must be a positive base-10 integer.`);
    normalized[key] = value;
  }
  const authorizationProofHash = cleanText(input?.authorizationProofHash, 64).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(authorizationProofHash)) throw new Error("A verified wallet authorization proof hash is required.");
  normalized.authorizationProofHash = authorizationProofHash;
  if (typeof input?.quoteExpiresAt !== "string" || !Number.isFinite(Date.parse(input.quoteExpiresAt))) {
    throw new Error("A verified provider quote expiry is required.");
  }
  normalized.quoteExpiresAt = new Date(input.quoteExpiresAt).toISOString();
  if (Date.parse(normalized.quoteExpiresAt) <= Date.now()) {
    throw new Error("Provider quote has expired.");
  }
  if (normalized.recipientNetwork !== normalized.toNetwork
    || normalized.refundNetwork !== normalized.fromNetwork) {
    throw new Error("Recipient and refund networks must match the exact quoted assets.");
  }
  for (const [networkKey, addressKey] of [
    ["recipientNetwork", "recipientAddress"],
    ["refundNetwork", "refundAddress"],
  ]) {
    const validator = ADDRESS_VALIDATORS.find((entry) => entry.network.test(normalized[networkKey]));
    if (!validator || !validator.address.test(normalized[addressKey])) {
      throw new Error(`${addressKey} does not match a supported address format for ${normalized[networkKey]}.`);
    }
  }
  return normalized;
}

export function transitionProviderSwapIntent(current, event) {
  const next = TRANSITIONS[current]?.[event];
  if (!next) throw new Error(`Invalid provider swap transition: ${current} + ${event}`);
  return next;
}

export function maySubmitProviderSwap(state) {
  return state === "authorized";
}

export function mayRetryProviderSwap(state) {
  return false;
}

export function mayReconcileProviderSwap(state) {
  return state === "commit_unknown";
}

export function sanitizeProviderSwapEventData(input = {}) {
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    if (!EVENT_FIELDS.has(key) || typeof value !== "string" || value.length > 512) continue;
    result[key] = value;
  }
  return result;
}

export async function createProviderSwapIntent(pool, rawInput) {
  const input = validateProviderSwapIntent(rawInput);
  const fingerprint = providerSwapIntentFingerprint(input);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const prior = await client.query(
      `SELECT * FROM provider_swap_intents WHERE idempotency_key = $1 FOR UPDATE`,
      [input.idempotencyKey],
    );
    if (prior.rows[0]) {
      if (prior.rows[0].request_fingerprint !== fingerprint) {
        throw new Error("Idempotency key was already used for different swap details.");
      }
      await client.query("COMMIT");
      return prior.rows[0];
    }

    await client.query(
      `INSERT INTO provider_swap_intents
        (idempotency_key, request_fingerprint, owner_wallet_address, wallet_network,
         provider_id, quote_reference, from_asset_id, to_asset_id, from_ticker, to_ticker,
         from_network, to_network, from_amount_atomic, to_amount_atomic, quote_expires_at,
         recipient_network, recipient_address, refund_network, refund_address,
         authorization_proof_hash, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'authorized')
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        input.idempotencyKey, fingerprint, input.ownerWalletAddress, input.walletNetwork,
        input.providerId, input.quoteReference, input.fromAssetId, input.toAssetId,
        input.fromTicker, input.toTicker, input.fromNetwork, input.toNetwork,
        input.fromAmountAtomic, input.toAmountAtomic, input.quoteExpiresAt,
        input.recipientNetwork, input.recipientAddress, input.refundNetwork,
        input.refundAddress, input.authorizationProofHash,
      ],
    );
    const created = await client.query(
      `SELECT * FROM provider_swap_intents WHERE idempotency_key = $1 FOR UPDATE`,
      [input.idempotencyKey],
    );
    const record = created.rows[0];
    if (!record || record.request_fingerprint !== fingerprint) {
      throw new Error("Could not persist the exact provider swap intent.");
    }
    await client.query(
      `INSERT INTO provider_swap_intent_events
        (idempotency_key, prior_state, next_state, event_type, event_data)
       VALUES ($1,'none','authorized','intent_authorized','{}'::jsonb)`,
      [input.idempotencyKey],
    );
    await client.query("COMMIT");
    return record;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function transitionProviderSwapIntentRecord(pool, idempotencyKey, event, eventData = {}) {
  const safeData = sanitizeProviderSwapEventData(eventData);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const currentResult = await client.query(
      `SELECT state, version FROM provider_swap_intents
        WHERE idempotency_key = $1 FOR UPDATE`,
      [idempotencyKey],
    );
    const current = currentResult.rows[0];
    if (!current) throw new Error("Provider swap intent not found.");
    const priorState = String(current.state);
    const nextState = transitionProviderSwapIntent(priorState, event);
    const updated = await client.query(
      `UPDATE provider_swap_intents
          SET state = $2,
              provider_order_id = COALESCE($3, provider_order_id),
              provider_status = COALESCE($4, provider_status),
              deposit_address = COALESCE($5, deposit_address),
              deposit_extra_id = COALESCE($6, deposit_extra_id),
              commit_unknown_at = CASE WHEN $2 = 'commit_unknown' THEN NOW() ELSE commit_unknown_at END,
              version = version + 1,
              updated_at = NOW()
        WHERE idempotency_key = $1 AND version = $7
        RETURNING *`,
      [
        idempotencyKey,
        nextState,
        safeData.provider_order_id ?? null,
        safeData.provider_status ?? null,
        safeData.deposit_address ?? null,
        safeData.deposit_extra_id ?? null,
        Number(current.version),
      ],
    );
    const record = updated.rows[0];
    if (!record) throw new Error("Provider swap intent changed concurrently; reconcile before retrying.");
    await client.query(
      `INSERT INTO provider_swap_intent_events
        (idempotency_key, prior_state, next_state, event_type, event_data)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [idempotencyKey, priorState, nextState, event, JSON.stringify(safeData)],
    );
    await client.query("COMMIT");
    return record;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function getProviderSwapIntent(pool, idempotencyKey, ownerWalletAddress) {
  const result = await pool.query(
    `SELECT idempotency_key, owner_wallet_address, wallet_network, provider_id,
            from_asset_id, to_asset_id, from_ticker, to_ticker, from_network, to_network,
            from_amount_atomic, to_amount_atomic, recipient_network, recipient_address,
            refund_network, refund_address, state, provider_order_id, provider_status,
            deposit_address, deposit_extra_id, commit_unknown_at, created_at, updated_at
       FROM provider_swap_intents
      WHERE idempotency_key = $1
        AND (
          (wallet_network = 'evm' AND lower(owner_wallet_address) = lower($2))
          OR (wallet_network <> 'evm' AND owner_wallet_address = $2)
        )
      LIMIT 1`,
    [idempotencyKey, ownerWalletAddress],
  );
  return result.rows[0] ?? null;
}
