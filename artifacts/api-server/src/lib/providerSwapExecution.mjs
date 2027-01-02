/**
 * providerSwapExecution.mjs — safe provider-swap (SimpleSwap/LetsExchange/…)
 * execution core: supported coin+network registry, request validation, and
 * an idempotent intent state machine over an injected store + provider.
 *
 * Live execution stays behind providerSwapExecutionDecision() in
 * spotTradingFlags.mjs (hard-closed, no env re-enable) until a durable
 * intent journal, verified provider keys and a re-audit land together.
 * This module is the verified-up-to-the-gate implementation: with a mock
 * provider/store it creates exactly one provider exchange per idempotency
 * key, never blind-retries an unknown submission, and never credits the
 * internal ledger. Provider swaps are custodial third-party exchanges:
 * the user sends funds to the provider's deposit address.
 */

// LetsExchange ceased operations 2026-10-01 (closed). SimpleSwap is the
// replacement execution venue: its provider ticker IS the network binding
// (e.g. usdterc20 = USDT on ERC20), so only coin+network pairs with a
// verified exact ticker below may be selectable. A8 is deliberately absent:
// no provider lists it; A8/ETH trades on the orderbook.
export const SIMPLESWAP_TICKERS = Object.freeze({
  "BTC:BTC": "btc", "ETH:ETH": "eth", "BSV:BSV": "bsv",
  "BNB:BEP20": "bnb-bsc", "SOL:SOL": "sol", "ADA:ADA": "ada",
  "DOGE:DOGE": "doge", "AVAX:AVAX": "avaxc", "MATIC:POL": "pol",
  "POL:POL": "pol", "USDT:ERC20": "usdterc20", "USDC:ERC20": "usdc",
  "LINK:ERC20": "link", "UNI:ERC20": "uni", "DAI:ERC20": "dai", "WBTC:ERC20": "wbtc",
});
export const PROVIDER_SWAP_SUPPORTED = Object.freeze(Object.fromEntries(
  [...new Set(Object.keys(SIMPLESWAP_TICKERS).map((k) => k.split(":")[0]))]
    .map((coin) => [coin, Object.keys(SIMPLESWAP_TICKERS)
      .filter((k) => k.startsWith(`${coin}:`)).map((k) => k.split(":")[1])]),
));
export function simpleSwapTicker(coin, network) {
  return SIMPLESWAP_TICKERS[`${String(coin ?? "").toUpperCase()}:${String(network ?? "").toUpperCase()}`] ?? null;
}

// Execution venues bind exact network AND refund: SimpleSwap (ticker),
// ChangeNOW (currency+network), Changelly (network-specific ticker).
// LetsExchange is closed. Quote-only venues cannot prove refund/network/
// calldata safety in their clients and must never be fake-enabled.
export const PROVIDER_SWAP_VENUES = Object.freeze(["simpleswap", "changenow", "changelly"]);
export const PROVIDER_SWAP_QUOTE_ONLY = Object.freeze({
  stealthex: "No refund-address field in client; quote comparison only.",
  swapzone: "No exact network binding in client (ticker only); quote comparison only.",
  lifi: "Non-custodial calldata withheld pending approval/calldata safety proof; quote only.",
  openocean: "Non-custodial calldata withheld pending approval/calldata safety proof; quote only.",
  letsexchange: "LetsExchange ceased operations 2026-10-01 (closed).",
});
// Verified EVM tokens: exact chain+contract, never symbol-only. Addresses
// cross-checked against the LI.FI registry in lifi.ts. Quotable != executable:
// execution additionally needs venue ticker + pair allowlist + caps + flip.
export const VERIFIED_EVM_TOKENS = Object.freeze([
  { symbol: "ETH", network: "ETH", chainId: 1, address: null, decimals: 18 },
  { symbol: "USDT", network: "ERC20", chainId: 1, address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
  { symbol: "USDC", network: "ERC20", chainId: 1, address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
  { symbol: "DAI", network: "ERC20", chainId: 1, address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18 },
  { symbol: "WBTC", network: "ERC20", chainId: 1, address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", decimals: 8 },
  { symbol: "LINK", network: "ERC20", chainId: 1, address: "0x514910771AF9Ca656af840dff83E8264EcF986CA", decimals: 18 },
  { symbol: "UNI", network: "ERC20", chainId: 1, address: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", decimals: 18 },
]);
// Batch 1 executable pairs (directional). A8/ETH is orderbook-only, untouched.
export const PROVIDER_SWAP_BATCH1_PAIRS = Object.freeze(
  ["ETH/USDT", "ETH/USDC", "ETH/DAI", "WBTC/ETH"]);
/** PS-B1-01: batch-one is a code-owned directional allowlist enforced
 *  at the execution boundary; env route allowlist can only narrow it. */
export function isProviderSwapBatch1Pair(coinFrom, coinTo) {
  return PROVIDER_SWAP_BATCH1_PAIRS.includes(
    `${String(coinFrom ?? "").toUpperCase()}/${String(coinTo ?? "").toUpperCase()}`);
}
export function providerSwapPairClassification() {
  return {
    executablePairs: [...PROVIDER_SWAP_BATCH1_PAIRS],
    quotableTokens: VERIFIED_EVM_TOKENS.map((t) => ({ ...t })),
    orderbookPairs: ["A8/ETH"],
    executionVenues: [...PROVIDER_SWAP_VENUES],
    quoteOnlyVenues: { ...PROVIDER_SWAP_QUOTE_ONLY },
  };
}
export const CHANGENOW_NETWORKS = Object.freeze({
  "ETH:ETH": "eth", "USDT:ERC20": "eth", "USDC:ERC20": "eth",
  "LINK:ERC20": "eth", "UNI:ERC20": "eth", "BTC:BTC": "btc",
  "SOL:SOL": "sol", "DOGE:DOGE": "doge", "ADA:ADA": "ada",
  "DAI:ERC20": "eth", "WBTC:ERC20": "eth",
});
export const CHANGELLY_TICKERS = Object.freeze({
  "ETH:ETH": "eth", "USDT:ERC20": "usdt20", "USDC:ERC20": "usdc",
  "LINK:ERC20": "link", "UNI:ERC20": "uni", "BTC:BTC": "btc",
  "SOL:SOL": "sol", "DOGE:DOGE": "doge", "ADA:ADA": "ada",
  "DAI:ERC20": "dai", "WBTC:ERC20": "wbtc",
});
export function venueTicker(venue, coin, network) {
  const key = `${String(coin ?? "").toUpperCase()}:${String(network ?? "").toUpperCase()}`;
  if (venue === "simpleswap") return SIMPLESWAP_TICKERS[key] ?? null;
  if (venue === "changelly") return CHANGELLY_TICKERS[key] ?? null;
  if (venue === "changenow") return CHANGENOW_NETWORKS[key] ? String(coin).toLowerCase() : null;
  return null;
}
export function venueNetwork(venue, coin, network) {
  const key = `${String(coin ?? "").toUpperCase()}:${String(network ?? "").toUpperCase()}`;
  return venue === "changenow" ? (CHANGENOW_NETWORKS[key] ?? null) : null;
}

// PS-R07: exact asset identity for every executable coin+network. Funding
// and provider creation bind chain + contract + decimals + the venue's
// provider asset (ticker/network), never symbol alone. A fake/custom token
// sharing a symbol cannot match this registry. priceId is the identity-bound
// USD observation source id (PS-R08); stable marks depeg-checked assets.
export const PROVIDER_ASSET_IDENTITIES = Object.freeze({
  "BTC:BTC": { chainId: null, contractAddress: null, decimals: 8, priceId: "bitcoin" },
  "ETH:ETH": { chainId: 1, contractAddress: null, decimals: 18, priceId: "ethereum" },
  "BSV:BSV": { chainId: null, contractAddress: null, decimals: 8, priceId: "bitcoin-sv" },
  "BNB:BEP20": { chainId: 56, contractAddress: null, decimals: 18, priceId: "binancecoin" },
  "SOL:SOL": { chainId: null, contractAddress: null, decimals: 9, priceId: "solana" },
  "ADA:ADA": { chainId: null, contractAddress: null, decimals: 6, priceId: "cardano" },
  "DOGE:DOGE": { chainId: null, contractAddress: null, decimals: 8, priceId: "dogecoin" },
  "AVAX:AVAX": { chainId: 43114, contractAddress: null, decimals: 18, priceId: "avalanche-2" },
  "MATIC:POL": { chainId: 137, contractAddress: null, decimals: 18, priceId: "polygon-ecosystem-token" },
  "POL:POL": { chainId: 137, contractAddress: null, decimals: 18, priceId: "polygon-ecosystem-token" },
  "USDT:ERC20": { chainId: 1, contractAddress: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6, priceId: "tether", stable: true },
  "USDC:ERC20": { chainId: 1, contractAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, priceId: "usd-coin", stable: true },
  "LINK:ERC20": { chainId: 1, contractAddress: "0x514910771af9ca656af840dff83e8264ecf986ca", decimals: 18, priceId: "chainlink" },
  "UNI:ERC20": { chainId: 1, contractAddress: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984", decimals: 18, priceId: "uniswap" },
  "DAI:ERC20": { chainId: 1, contractAddress: "0x6b175474e89094c44da98b954eedeac495271d0f", decimals: 18, priceId: "dai", stable: true },
  "WBTC:ERC20": { chainId: 1, contractAddress: "0x2260fac5e5542a773aa44fbcdf7c193bc2c599", decimals: 8, priceId: "wrapped-bitcoin" },
});
export function providerAssetIdentity(venue, coin, network) {
  const v = String(venue ?? "").toLowerCase();
  const c = String(coin ?? "").toUpperCase();
  const n = String(network ?? "").toUpperCase();
  const base = PROVIDER_ASSET_IDENTITIES[`${c}:${n}`];
  const providerAsset = venueTicker(v, c, n);
  if (!base || !providerAsset) return null;
  const providerNetwork = venueNetwork(v, c, n);
  return { venue: v, coin: c, network: n, chainId: base.chainId,
    contractAddress: base.contractAddress, decimals: base.decimals,
    priceId: base.priceId, stable: base.stable === true,
    providerAsset, providerNetwork };
}
export function providerAssetIdentityString(venue, coin, network) {
  const id = providerAssetIdentity(venue, coin, network);
  if (!id) return null;
  return [id.venue, id.coin, id.network, id.chainId ?? "-",
    id.contractAddress ?? "-", id.decimals, id.providerAsset,
    id.providerNetwork ?? "-"].join("|");
}

const EVM_NETWORKS = new Set(["ETH", "ERC20", "BEP20", "POL", "ARBITRUM", "OPTIMISM", "AVAX", "ETC"]);
const ADDRESS_RE = {
  evm: /^0x[0-9a-fA-F]{40}$/,
  btcLike: /^(bc1|tb1|ltc1|bch|bitcoincash:)?[a-zA-Z0-9]{25,62}$/,
  xrp: /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/,
  sol: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  trx: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
};

export function isSupportedProviderPair(coinFrom, networkFrom, coinTo, networkTo) {
  const from = PROVIDER_SWAP_SUPPORTED[String(coinFrom ?? "").toUpperCase()];
  const to = PROVIDER_SWAP_SUPPORTED[String(coinTo ?? "").toUpperCase()];
  return Boolean(
    from?.includes(String(networkFrom ?? "").toUpperCase()) &&
    to?.includes(String(networkTo ?? "").toUpperCase()) &&
    String(coinFrom).toUpperCase() !== String(coinTo).toUpperCase(),
  );
}

export function validateProviderAddress(address, network) {
  const value = String(address ?? "").trim();
  const net = String(network ?? "").toUpperCase();
  if (!value || /\s/.test(value) || value.length < 10 || value.length > 200) return false;
  if (EVM_NETWORKS.has(net)) return ADDRESS_RE.evm.test(value);
  if (["BTC", "BCH", "LTC", "DOGE", "BSV", "DASH", "ZEC"].includes(net)) return ADDRESS_RE.btcLike.test(value);
  if (net === "XRP") return ADDRESS_RE.xrp.test(value);
  if (net === "SOL") return ADDRESS_RE.sol.test(value);
  if (net === "TRC20") return ADDRESS_RE.trx.test(value);
  return true; // other networks: length/no-whitespace only, provider re-validates
}

function fail(code, error) {
  return { ok: false, code, error, orderCreated: false, retrySafe: true };
}

/** Validate one provider-swap create request against a fresh quote. */
export function validateProviderSwapRequest(input = {}, now = Date.now()) {
  const coinFrom = String(input.coinFrom ?? "").toUpperCase();
  const coinTo = String(input.coinTo ?? "").toUpperCase();
  const networkFrom = String(input.networkFrom ?? "").toUpperCase();
  const networkTo = String(input.networkTo ?? "").toUpperCase();
  const venue = String(input.venue ?? "").toLowerCase();
  const amount = Number(input.amount);
  const recipient = String(input.recipient ?? "").trim();
  const refundAddress = String(input.refundAddress ?? "").trim();
  const idempotencyKey = String(input.idempotencyKey ?? "");
  const ownerWallet = String(input.ownerWallet ?? "").trim().toLowerCase();

  if (!PROVIDER_SWAP_VENUES.includes(venue)) {
    return fail("PROVIDER_SWAP_VENUE_UNSUPPORTED", `Venue ${venue || "(missing)"} has no verified execution adapter.`);
  }
  if (!venueTicker(venue, coinFrom, networkFrom) || !venueTicker(venue, coinTo, networkTo)
      || coinFrom === coinTo) {
    return fail(
      "PROVIDER_SWAP_PAIR_UNSUPPORTED",
      `${coinFrom || "?"} (${networkFrom || "?"}) → ${coinTo || "?"} (${networkTo || "?"}) is not a provider-supported coin+network pair. A8 is not provider-listed; trade A8/ETH on the orderbook.`,
    );
  }
  if (!Number.isFinite(amount) || amount <= 0) return fail("PROVIDER_SWAP_AMOUNT_INVALID", "Amount must be positive.");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
    return fail("PROVIDER_SWAP_IDEMPOTENCY_KEY_INVALID", "A 16–128 character idempotency key is required.");
  }
  if (!validateProviderAddress(recipient, networkTo)) {
    return fail("PROVIDER_SWAP_RECIPIENT_INVALID", `Recipient is not a valid ${networkTo} address.`);
  }
  if (!validateProviderAddress(refundAddress, networkFrom)) {
    return fail("PROVIDER_SWAP_REFUND_INVALID", `Refund address is not a valid ${networkFrom} address.`);
  }
  if (!/^0x[0-9a-f]{40}$/.test(ownerWallet)) {
    return fail("PROVIDER_SWAP_OWNER_REQUIRED", "An authenticated owner wallet is required.");
  }
  if (input.recipientExtraId || input.refundExtraId || input.withdrawalExtraId) {
    return fail("PROVIDER_SWAP_EXTRA_ID_UNSUPPORTED", "Memo/tag pairs are not supported for provider swap execution.");
  }
  // PS-R07: exact asset identities are server-derived from the registry
  // and, when the signed request carries them, must match exactly. A
  // fake/custom contract, wrong chain or wrong decimals never matches.
  const assetFrom = providerAssetIdentityString(venue, coinFrom, networkFrom);
  const assetTo = providerAssetIdentityString(venue, coinTo, networkTo);
  if (!assetFrom || !assetTo) {
    return fail("PROVIDER_SWAP_ASSET_IDENTITY_MISMATCH",
      "Exact chain/contract/decimals/provider-asset identity is unavailable for this pair.");
  }
  if ((input.assetFrom != null && String(input.assetFrom) !== assetFrom)
      || (input.assetTo != null && String(input.assetTo) !== assetTo)) {
    return fail("PROVIDER_SWAP_ASSET_IDENTITY_MISMATCH",
      "Signed asset identity does not match the verified chain/contract/decimals/provider asset.");
  }
  // PS-R10: minReceived is an explicit user-signed floor. It is never
  // optional and never server-derived from the estimate.
  const clientMinReceived = input.minReceived == null || input.minReceived === ""
    ? null : Number(input.minReceived);
  if (!(clientMinReceived > 0) || !Number.isFinite(clientMinReceived)) {
    return fail("PROVIDER_SWAP_MIN_RECEIVED_REQUIRED",
      "An explicit positive minReceived floor, signed by the user, is required.");
  }
  const value = {
    venue, coinFrom, coinTo, networkFrom, networkTo, amount,
    recipient, refundAddress, idempotencyKey, ownerWallet,
    assetFrom, assetTo, clientMinReceived,
    // Owner-namespaced journal key (F5): another owner cannot squat/read it.
    journalKey: `${ownerWallet}:${idempotencyKey}`,
  };
  return { ok: true, value };
}

/** Apply a fresh SERVER quote. Client-supplied quote data never reaches here. */
export function applyServerQuote(value, quote, now = Date.now()) {
  const estimatedOutput = Number(quote?.estimatedOutput);
  const minAmount = Number(quote?.minAmount);
  const maxAmount = Number(quote?.maxAmount);
  // SimpleSwap is floating-rate: no rate_id. Freshness is the server
  // re-quote itself (60s expiry below); min/max come from /get_ranges and
  // max may be unbounded (null) — USD caps still bound the order.
  const rateId = quote?.rateId ? String(quote.rateId) : null;
  if (minAmount > 0 && value.amount < minAmount) return fail("PROVIDER_SWAP_AMOUNT_BELOW_MIN", `Amount is below the provider minimum ${minAmount} ${value.coinFrom}.`);
  if (maxAmount > 0 && value.amount > maxAmount) return fail("PROVIDER_SWAP_AMOUNT_ABOVE_MAX", `Amount exceeds the provider maximum ${maxAmount} ${value.coinFrom}.`);
  if (!(estimatedOutput > 0) || !(minAmount > 0)) {
    return fail("PROVIDER_SWAP_QUOTE_INVALID", "Server quote is incomplete; no exchange created.");
  }
  // PS-01: floating quotes cannot enforce minReceived at settlement.
  // Execution requires a provider fixed-rate lock (rateId + expiry);
  // floating venues/pairs stay quote-only rather than advertising a floor.
  if (quote?.rateType !== "fixed" || !rateId) {
    return fail("PROVIDER_SWAP_FIXED_RATE_UNAVAILABLE", "Fixed-rate provider quote unavailable; floating-rate execution cannot enforce minReceived.");
  }
  // PS-R10: explicit signed floor only; no server-derived 99% default.
  if (!(value.clientMinReceived > 0)) {
    return fail("PROVIDER_SWAP_MIN_RECEIVED_REQUIRED",
      "An explicit positive minReceived floor, signed by the user, is required.");
  }
  const minReceived = value.clientMinReceived;
  if (minReceived > estimatedOutput || minReceived < estimatedOutput * 0.9) {
    return fail("PROVIDER_SWAP_QUOTE_INVALID", "minReceived is outside the server quote tolerance.");
  }
  const expiresAt = Number(quote?.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 5 * 60_000) {
    return fail("PROVIDER_SWAP_QUOTE_INVALID", "Fixed-rate quote expiry is missing or stale; no exchange created.");
  }
  const quoteExpiresAt = expiresAt;
  const out = { ...value, estimatedOutput, minReceived, rateId, rateType: "fixed", quoteExpiresAt };
  out.fingerprint = JSON.stringify([
    out.ownerWallet, out.venue, out.coinFrom, out.networkFrom, out.coinTo,
    out.networkTo, out.amount, out.recipient, out.refundAddress, out.minReceived,
    out.assetFrom, out.assetTo,
  ]);
  return { ok: true, value: out };
}

export const PROVIDER_SWAP_USD_MAX_AGE_MS = 5 * 60_000;
export const PROVIDER_SWAP_STABLE_DEPEG_BAND = 0.01;

/**
 * PS-R08: USD cap valuation from a fresh, identity-bound observed price.
 * Nominal stable pegs, static fallbacks, symbol-only prices, stale/future
 * observations and depegged stables all fail closed. The observation must
 * name the exact signed asset identity and its price-source id.
 */
export function validateProviderSwapUsdValuation({ value, valuation, now = Date.now() }) {
  const identity = providerAssetIdentity(value.venue, value.coinFrom, value.networkFrom);
  const price = Number(valuation?.priceUsd);
  const observedAt = Number(valuation?.observedAt);
  if (!identity || !valuation || valuation.nominal === true
      || valuation.assetIdentity !== value.assetFrom
      || valuation.priceId !== identity.priceId
      || typeof valuation.source !== "string" || !valuation.source
      || /nominal|fallback|static/i.test(valuation.source)
      || !(price > 0) || !Number.isFinite(price)
      || !Number.isFinite(observedAt)
      || observedAt > now + 60_000
      || now - observedAt > PROVIDER_SWAP_USD_MAX_AGE_MS) {
    return fail("PROVIDER_SWAP_USD_VALUATION_UNAVAILABLE",
      "Fresh identity-bound observed USD price unavailable; provider swap caps cannot be verified.");
  }
  if (identity.stable && Math.abs(price - 1) > PROVIDER_SWAP_STABLE_DEPEG_BAND) {
    return fail("PROVIDER_SWAP_USD_DEPEG",
      "Stablecoin USD price is outside the depeg band; provider swap execution fails closed.");
  }
  return { ok: true, priceUsd: price, amountUsd: value.amount * price,
    observedAt, source: valuation.source };
}

/** F5 tiny-test envelope: allowlisted owner, pair allowlist, hard USD caps. */
export function validateProviderSwapEnvelope({ value, valuation, dailyUsdUsed = 0, env = {}, now = Date.now() }) {
  const list = (raw) => String(raw ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  // PS-R06: provider-swap authorization is independent — spot allowlist
  // never authorizes this surface; missing/empty config denies.
  const wallets = list(env.PROVIDER_SWAP_WALLET_ALLOWLIST);
  if (!wallets.length || !wallets.includes(value.ownerWallet)) {
    return fail("PROVIDER_SWAP_OWNER_NOT_ALLOWLISTED", "This wallet is not allowlisted for provider swap execution.");
  }
  // Route allowlist binds venue + pair + both networks explicitly:
  // PROVIDER_SWAP_ROUTE_ALLOWLIST="simpleswap:ETH/ETH>USDT/ERC20,..."
  const routes = list(env.PROVIDER_SWAP_ROUTE_ALLOWLIST);
  const route = `${value.venue}:${value.coinFrom}/${value.networkFrom}>${value.coinTo}/${value.networkTo}`.toLowerCase();
  if (!routes.length || !routes.includes(route)) {
    return fail("PROVIDER_SWAP_PAIR_NOT_ALLOWLISTED", "This venue/pair/network route is not allowlisted for provider swap execution.");
  }
  // PS-R08: amountUsd is derived only from the validated observation;
  // a caller-supplied amountUsd is never trusted.
  const valued = validateProviderSwapUsdValuation({ value, valuation, now });
  if (!valued.ok) return valued;
  const amountUsd = valued.amountUsd;
  // PS-04: hard ceilings $25/order, $50/day — env may only lower them.
  const cap = (raw, dflt) => { const n = raw == null || raw === "" ? dflt : Number(raw); return Number.isFinite(n) && n > 0 && n <= dflt ? n : null; };
  const maxOrder = cap(env.PROVIDER_SWAP_MAX_ORDER_USD, 25);
  const maxDaily = cap(env.PROVIDER_SWAP_MAX_DAILY_USD, 50);
  if (maxOrder == null || maxDaily == null || !(amountUsd > 0)) {
    return fail("PROVIDER_SWAP_CAP_CONFIG_INVALID", "Provider swap caps/valuation are not safely configured.");
  }
  if (amountUsd > maxOrder) return fail("PROVIDER_SWAP_ORDER_CAP_EXCEEDED", `Amount exceeds the $${maxOrder} provider-swap order cap.`);
  if (Number(dailyUsdUsed) + amountUsd > maxDaily) return fail("PROVIDER_SWAP_DAILY_CAP_EXCEEDED", `Amount exceeds the $${maxDaily} provider-swap daily cap.`);
  if (!isProviderSwapBatch1Pair(value.coinFrom, value.coinTo)) {
    return fail("PROVIDER_SWAP_PAIR_NOT_BATCH1",
      "This pair is outside the batch-one execution allowlist; quote-only.");
  }
  return { ok: true, amountUsd, maxOrderUsd: maxOrder, maxDailyUsd: maxDaily,
    usdPrice: valued.priceUsd, usdObservedAt: valued.observedAt, usdSource: valued.source };
}

const IMMUTABLE_FIELDS = ["ownerWallet","venue","coinFrom","networkFrom","coinTo","networkTo","amount","recipient","refundAddress","assetFrom","assetTo"];

// PS-R09: exposure is retained until a definite terminal state. A created
// but unsettled exchange still counts — it does not age out after 24h.
export const PROVIDER_SWAP_TERMINAL_STATES = Object.freeze(
  ["failed_definite", "terminal_settled", "terminal_failed"]);
export function isProviderSwapTerminalState(state) {
  return PROVIDER_SWAP_TERMINAL_STATES.includes(String(state ?? ""));
}
export function isProviderSwapExposureState(state) {
  return !isProviderSwapTerminalState(state);
}
const PROVIDER_TERMINAL_STATUS = Object.freeze({
  finished: "terminal_settled", success: "terminal_settled",
  done: "terminal_settled", completed: "terminal_settled",
  failed: "terminal_failed", error: "terminal_failed",
  expired: "terminal_failed", overdue: "terminal_failed",
  refunded: "terminal_failed", refund: "terminal_failed",
  cancelled: "terminal_failed", canceled: "terminal_failed",
});
export function providerSwapTerminalStateForStatus(status) {
  return PROVIDER_TERMINAL_STATUS[String(status ?? "").trim().toLowerCase()] ?? null;
}
const PROVIDER_REFUND_STATUSES = Object.freeze(
  ["refunded", "refund"]);
/** PS-PAY-02 + PR #210 residuals: provider status alone never closes
 *  exposure. terminal_settled requires DISTINCT payout evidence:
 *  well-formed payout tx (txTo/payoutHash, never refundHash), mandatory
 *  finite amount >= signed minReceived, and a MANDATORY reported
 *  recipient equal to the signed recipient. Any terminal_failed
 *  requires DISTINCT refund evidence: well-formed refundHash (never
 *  txTo/payoutHash), MANDATORY reported refund address equal to the
 *  signed refund address, and a refund amount bound to the ACTUAL
 *  funded/original-deposit amount (R30 T2a: no fallback to the
 *  intended amount): refund >= funded - documented refund fee (fee defaults to
 *  0 when unreported, so an unexplained shortfall is a PARTIAL refund
 *  and exposure is retained) and refund <= funded. Same hash as both
 *  legs -- hex compared case-insensitively (0x ignored), Solana
 *  base58 compared case-sensitively -- is confusion and rejects.
 *  Missing/invalid/confused/partial evidence
 *  retains exposure (terminalState null). */
const cleanTx = (v) => { const t = v == null ? "" : String(v).trim(); return t || null; };
const cleanAmt = (v) => { if (v == null || v === "") return null;
  const n = Number(v); return Number.isFinite(n) ? n : null; };
/** Normalised tx identity for leg-confusion checks: hex hashes are
 *  case-insensitive and the 0x prefix is presentation, not identity.
 *  Solana signatures are base58 and CASE-SENSITIVE: a case-mutated
 *  signature is a different transaction, never the same leg. */
export function normalizeProviderTxHash(v, network) {
  const t = cleanTx(v); if (!t) return null;
  if (String(network ?? "").trim().toUpperCase() === "SOL") return t;
  return t.toLowerCase().replace(/^0x/, "");
}
/** Same-transaction check across legs: if either leg is Solana the
 *  comparison is exact/case-sensitive; otherwise hex-normalised. */
export function providerTxHashesEqual(a, networkA, b, networkB) {
  const x = cleanTx(a), y = cleanTx(b);
  if (!x || !y) return false;
  const sol = [networkA, networkB]
    .some((n) => String(n ?? "").trim().toUpperCase() === "SOL");
  return sol ? x === y
    : normalizeProviderTxHash(x) === normalizeProviderTxHash(y);
}
/** Approved refund-fee ceiling: a provider-reported refund fee may
 *  explain at most 10% of the funded amount, and never more than a
 *  signed intent cap (intent.maxRefundFee) when one is present. A
 *  larger reported fee is not an approved deduction -- exposure is
 *  retained for operator reconciliation, never auto-closed. */
export const PROVIDER_REFUND_FEE_CAP_FRACTION = 0.10;
/** Network-aware tx-hash format. FAIL CLOSED: only networks with a
 *  known hash shape validate; an unknown/missing network or alias
 *  never validates, so terminal evidence on an unintended network
 *  cannot close exposure (PR #211 residual). */
export function isValidProviderTxHash(v, network) {
  const t = cleanTx(v); if (!t || /\s/.test(t)) return false;
  const net = String(network ?? "").trim().toUpperCase();
  if (EVM_NETWORKS.has(net)) return /^0x[0-9a-fA-F]{64}$/.test(t);
  if (["BTC", "BCH", "LTC", "DOGE", "BSV", "DASH", "ZEC", "ADA",
       "XRP", "TRC20"].includes(net))
    return /^[0-9a-fA-F]{64}$/.test(t);
  if (net === "SOL") return /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(t);
  return false;
}
export function providerSwapPayoutReconciliation(intent, live) {
  const status = String(live?.status ?? "").trim().toLowerCase();
  const mapped = providerSwapTerminalStateForStatus(status);
  // H3: this layer is PROVIDER-REPORTED evidence only. payoutVerified /
  // refundVerified here mean "provider report is internally bound and
  // complete", never on-chain proof; getProviderSwapStatus adds the
  // EVM on-chain gate before exposure closes and only then reports
  // payoutVerified/onchainVerified to callers.
  const base = { terminalState: null, payoutVerified: false, refundVerified: false,
    payoutProviderReported: false, refundProviderReported: false,
    evidenceSource: "provider_reported", onchainVerified: false,
    reason: null, payoutTx: null, payoutAmount: null,
    refundTx: null, refundAmount: null, evidence: null };
  if (!mapped) return base;
  // H3: status response must bind to the recorded exchange id. Venue
  // clients enforce this at parse time; re-check here so no injected /
  // future client can settle a different exchange's evidence.
  if (intent?.providerId != null && String(intent.providerId).trim() !== ""
      && String(live?.providerId ?? "").trim() !== String(intent.providerId).trim()) {
    return { ...base, reason: live?.providerId == null
      ? "provider_id_missing" : "provider_id_mismatch" };
  }
  const payoutTx = cleanTx(live?.txTo ?? live?.payoutHash);
  const refundTx = cleanTx(live?.refundHash);
  if (payoutTx && refundTx
      && providerTxHashesEqual(payoutTx, intent?.networkTo,
        refundTx, intent?.networkFrom)) {
    return { ...base, reason: "payout_refund_evidence_confused" };
  }
  if (mapped === "terminal_settled") {
    if (!payoutTx) return { ...base, reason: "payout_evidence_missing" };
    if (!isValidProviderTxHash(payoutTx, intent?.networkTo))
      return { ...base, reason: "payout_tx_invalid" };
    const payoutAmount = cleanAmt(live?.payoutAmount ?? live?.amountTo);
    if (payoutAmount == null) return { ...base, reason: "payout_amount_missing" };
    const minReceived = cleanAmt(intent?.minReceived);
    if (!(minReceived > 0) || !(payoutAmount > 0) || payoutAmount < minReceived) {
      return { ...base, reason: "payout_below_min_received" };
    }
    const reportedRecipient = live?.recipient ?? live?.payoutAddress ?? null;
    if (reportedRecipient == null || String(reportedRecipient).trim() === "")
      return { ...base, reason: "payout_recipient_missing" };
    if (!providerAddressEqual(reportedRecipient, intent?.recipient, intent?.networkTo)) {
      return { ...base, reason: "payout_recipient_mismatch" };
    }
    return { ...base, terminalState: mapped, payoutVerified: true,
      payoutProviderReported: true,
      payoutTx, payoutAmount,
      evidence: { kind: "payout", status, tx: payoutTx, amount: payoutAmount,
        // H3: evidence address is the provider-REPORTED address (already
        // checked equal to the signed recipient), not a copy of intent.
        address: String(reportedRecipient).trim(),
        network: intent?.networkTo ?? null,
        source: "provider_reported", onchainVerified: false,
        providerId: live?.providerId ?? intent?.providerId ?? null,
        payoutAmountSemantics: live?.payoutAmountSemantics ?? null } };
  }
  // terminal_failed: no close without refund evidence, whatever the
  // provider word (failed/expired/cancelled/refunded).
  if (!refundTx) return { ...base, reason: "refund_evidence_missing" };
  if (!isValidProviderTxHash(refundTx, intent?.networkFrom))
    return { ...base, reason: "refund_tx_invalid" };
  const refundAmount = cleanAmt(live?.refundAmount);
  if (refundAmount == null) return { ...base, reason: "refund_amount_missing" };
  if (!(refundAmount > 0)) return { ...base, reason: "refund_amount_invalid" };
  const reportedRefund = live?.refundAddress ?? null;
  if (reportedRefund == null || String(reportedRefund).trim() === "")
    return { ...base, reason: "refund_address_missing" };
  if (!providerAddressEqual(reportedRefund, intent?.refundAddress, intent?.networkFrom)) {
    return { ...base, reason: "refund_address_mismatch" };
  }
  // R30 T2a: refund bound to the ACTUAL funded (original deposit)
  // amount less DOCUMENTED refund fee only, fee capped (see
  // PROVIDER_REFUND_FEE_CAP_FRACTION / signed intent.maxRefundFee).
  // The funded-amount fallback is DELETED: the intended amount /
  // amountFrom is what the user was told to send, not proof of what
  // was funded (over-funding would let a partial refund close
  // exposure). Only a verified intent.fundedAmount or the provider
  // status actual-deposit amount (live.fundedAmount, parsed from
  // amount_from/amountFrom, never expected*) counts; absent or
  // conflicting funded evidence retains exposure, retryable.
  // R31 T2b B2: only a persisted VERIFIED funded amount bounds a
  // refund. Provider amount_from/amountFrom is an intended-amount
  // echo at creation with unproven per-venue semantics: an
  // over-funded partial refund could otherwise close short. Echo-only
  // evidence stays exposure-open/retryable until funded is proven
  // (on-chain deposit proof / operator reconciliation) and persisted.
  const intentFunded = typeof intent?.fundedAmount === "boolean"
    ? null : cleanAmt(intent?.fundedAmount);
  // Echo as cross-check only: provider reporting a different funded
  // amount than the persisted verified value vetoes closure.
  const echo = typeof live?.providerReportedFundedAmount === "boolean"
    ? null : cleanAmt(live?.providerReportedFundedAmount ?? live?.fundedAmount);
  if (intentFunded != null && echo != null
      && Math.abs(intentFunded - echo)
        > Math.max(1e-12, Math.max(intentFunded, echo) * 1e-9))
    return { ...base, reason: "refund_funded_amount_mismatch",
      fundedBasis: null, refundFundedAmount: null };
  const fundedBasis = intentFunded != null ? "verified_funded_amount" : null;
  const funded = intentFunded;
  if (!(funded > 0))
    return { ...base, reason: "refund_funded_amount_unproven", fundedBasis };
  const feeRaw = live?.refundFee ?? live?.refund_fee ?? null;
  const refundFee = feeRaw == null ? 0 : cleanAmt(feeRaw);
  if (refundFee == null || refundFee < 0 || refundFee >= funded)
    return { ...base, reason: "refund_fee_invalid",
      refundFundedAmount: funded, fundedBasis };
  // A PRESENT signed cap that is invalid rejects -- it never falls
  // back to the default 10% ceiling (that would widen the signed term).
  const signedCapRaw = intent?.maxRefundFee;
  const signedCap = signedCapRaw == null ? null : cleanAmt(signedCapRaw);
  if (signedCapRaw != null
      && (typeof signedCapRaw === "boolean" || signedCap == null
        || signedCap < 0))
    return { ...base, reason: "refund_fee_cap_invalid",
      refundFundedAmount: funded, fundedBasis, refundFee };
  const refundFeeCap = signedCap != null
    ? Math.min(funded * PROVIDER_REFUND_FEE_CAP_FRACTION, signedCap)
    : funded * PROVIDER_REFUND_FEE_CAP_FRACTION;
  const feeCapBasis = signedCap != null
    && signedCap < funded * PROVIDER_REFUND_FEE_CAP_FRACTION
    ? "signed_max_refund_fee" : "default_10pct_of_funded";
  const eps = Math.max(1e-12, funded * 1e-9);
  if (refundFee > refundFeeCap + eps)
    return { ...base, reason: "refund_fee_exceeds_cap",
      refundFundedAmount: funded, fundedBasis, refundFee,
      refundFeeCap, feeCapBasis };
  const expectedMin = funded - refundFee;
  if (refundAmount < expectedMin - eps)
    return { ...base, reason: "refund_partial_exposure_retained",
      refundExpectedMin: expectedMin, refundFundedAmount: funded,
      fundedBasis, refundFee, refundFeeCap, feeCapBasis };
  if (refundAmount > funded + eps)
    return { ...base, reason: "refund_amount_exceeds_funded",
      refundExpectedMin: expectedMin, refundFundedAmount: funded,
      fundedBasis, refundFee, refundFeeCap, feeCapBasis };
  return { ...base, terminalState: mapped, refundVerified: true,
    refundProviderReported: true,
    refundTx, refundAmount,
    evidence: { kind: "refund", status, tx: refundTx, amount: refundAmount,
      address: String(reportedRefund).trim(),
      network: intent?.networkFrom ?? null,
      source: "provider_reported", onchainVerified: false,
      providerId: live?.providerId ?? intent?.providerId ?? null,
      fundedAmount: funded, fundedBasis, refundFee,
      refundExpectedMin: expectedMin,
      depositAddress: intent?.depositAddress ?? null,
      refundFeeCap, feeCapBasis } };
}
export const PROVIDER_SWAP_FUNDABLE_STATUSES = Object.freeze(
  ["wait", "waiting", "pending", "new", "awaiting_deposit", "awaiting-deposit"]);
/** FE-R07/PS-R09: deposit instructions are fundable only on a fresh
 *  fundable provider status, before the provider-confirmed expiry. */
export function providerSwapFundingDecision(intent, providerStatus, now = Date.now()) {
  const expiresAt = Number(intent?.quoteExpiresAt);
  const status = String(providerStatus ?? "").trim().toLowerCase();
  if (!intent || intent.state !== "created" || !intent.depositAddress) {
    return { allowed: false, reason: "intent_not_created", expiresAt: Number.isFinite(expiresAt) ? expiresAt : null };
  }
  if (!PROVIDER_SWAP_FUNDABLE_STATUSES.includes(status)) {
    return { allowed: false, reason: "provider_status_not_fundable", expiresAt: Number.isFinite(expiresAt) ? expiresAt : null };
  }
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return { allowed: false, reason: "funding_expired", expiresAt: Number.isFinite(expiresAt) ? expiresAt : null };
  }
  return { allowed: true, reason: null, expiresAt };
}
/** Network-aware address equality: EVM hex is case-insensitive;
 *  base58/bech32-style addresses (SOL/BTC/…) are case-sensitive, so a
 *  case-mutated address is a different recipient, never a match. */
export function providerAddressEqual(a, b, network) {
  if (a == null || b == null) return false;
  const x = String(a).trim(), y = String(b).trim();
  return EVM_NETWORKS.has(String(network ?? "").toUpperCase())
    ? x.toLowerCase() === y.toLowerCase() : x === y;
}
export function sameImmutableIntent(existing, value) {
  if (!existing || !value) return false;
  for (const f of IMMUTABLE_FIELDS) {
    const a = existing[f], b = value[f];
    if (f === "amount") { if (Number(a) !== Number(b)) return false; }
    else if ((f === "assetFrom" || f === "assetTo") && (a == null || b == null)) continue;
    else if (f === "recipient") {
      if (!providerAddressEqual(a, b, existing.networkTo ?? value.networkTo)) return false;
    } else if (f === "refundAddress") {
      if (!providerAddressEqual(a, b, existing.networkFrom ?? value.networkFrom)) return false;
    }
    else if (String(a ?? "").toLowerCase() !== String(b ?? "").toLowerCase()) return false;
  }
  // A retry naming a higher floor than the journaled intent is a conflict;
  // a lower/absent floor recovers the recorded intent (PS-03).
  if (value.clientMinReceived != null && existing.minReceived != null
      && Number(value.clientMinReceived) > Number(existing.minReceived)) return false;
  return true;
}
export function providerSwapDuplicateResult(existing, value) {
  if (!sameImmutableIntent(existing, value)) {
    return { ok: false, status: 409, code: "PROVIDER_SWAP_IDEMPOTENCY_CONFLICT",
      error: "Idempotency key was already used for a different swap.",
      orderCreated: existing.state === "created" || existing.state === "terminal_settled" ? true
        : isProviderSwapTerminalState(existing.state) ? false : "unknown",
      retrySafe: false, intent: existing, duplicate: true };
  }
  if (existing.state === "created" || existing.state === "terminal_settled") {
    return { ok: true, status: 200, code: null, error: null, orderCreated: true, retrySafe: false, intent: existing, duplicate: true };
  }
  const definite = isProviderSwapTerminalState(existing.state);
  return { ok: false, status: definite ? 422 : 502,
    code: definite ? "PROVIDER_SWAP_REJECTED" : "PROVIDER_SWAP_UNKNOWN_SUBMISSION",
    error: definite
      ? "This intent reached a definite terminal state; use a new idempotency key for a new attempt."
      : "Provider submission outcome is pending/unknown; do not retry with a new key.",
    // PS-06: unresolved duplicate is unknown, never asserted non-created.
    orderCreated: definite ? false : "unknown", retrySafe: false, intent: existing, duplicate: true };
}
/** PS-03: recover a journaled intent without a fresh quote or cap capacity. */
export async function recoverProviderSwapIntent({ store, value }) {
  const existing = await store.get(value.journalKey);
  return existing ? providerSwapDuplicateResult(existing, value) : null;
}

/**
 * R30 T2a journal CAS: every state transition compare-and-swaps on the
 * expected state (+ version when the intent was read back from the
 * journal; version is the journal updatedAt ms / memory-store counter,
 * no schema change). Returns true when this call applied the patch,
 * false when a concurrent/duplicate transition already won — the loser
 * is a no-op and must never overwrite the winner. Legacy stores that
 * return undefined are treated as applied (they cannot report a loss);
 * the journal + memory stores always return a boolean.
 */
export async function providerSwapCasUpdate(store, key, patch, expected) {
  const applied = await store.update(key, patch, expected);
  return applied !== false;
}
const casExpected = (intent) => ({
  state: intent?.state ?? null,
  version: intent?.version ?? null,
});

/**
 * Create at most one provider exchange per idempotency key.
 * store: { get(key), put(intent), update(key, patch) } — durable impl must
 * make put() atomic (unique key); the in-memory store is for tests only.
 * provider: { create(value) -> {providerId, depositAddress, depositExtraId?} }
 * A provider error with definite===true (or 4xx status) is a definite
 * rejection; anything else is unknown_submission and is NEVER retried
 * automatically — the same key returns the recorded intent.
 */
export async function createProviderSwap({ gate, gateProvider, store, provider, value, now = Date.now(), nowProvider = Date.now }) {
  if (!gate?.allowed) {
    return { ok: false, status: 503, code: gate?.code ?? "PROVIDER_SWAP_EXECUTION_DISABLED",
      error: gate?.error ?? "Provider swap execution is disabled.",
      orderCreated: false, retrySafe: true, intent: null };
  }
  if (!isProviderSwapBatch1Pair(value.coinFrom, value.coinTo)) {
    return { ok: false, status: 403, code: "PROVIDER_SWAP_PAIR_NOT_BATCH1",
      error: "This pair is outside the batch-one execution allowlist; quote-only.",
      orderCreated: false, retrySafe: true, intent: null };
  }
  const key = value.journalKey;
  const duplicateResult = (existing) => providerSwapDuplicateResult(existing, value);
  const existing = await store.get(key);
  if (existing) return duplicateResult(existing);

  const intent = {
    idempotencyKey: key, clientIdempotencyKey: value.idempotencyKey,
    ownerWallet: value.ownerWallet, amountUsd: value.amountUsd ?? null,
    fingerprint: value.fingerprint, state: "pending_submission", venue: value.venue,
    coinFrom: value.coinFrom, networkFrom: value.networkFrom,
    coinTo: value.coinTo, networkTo: value.networkTo, amount: value.amount,
    recipient: value.recipient, refundAddress: value.refundAddress,
    assetFrom: value.assetFrom, assetTo: value.assetTo,
    estimatedOutput: value.estimatedOutput, minReceived: value.minReceived,
    quoteExpiresAt: value.quoteExpiresAt, rateId: value.rateId ?? null,
    providerId: null, depositAddress: null, createdAt: now,
  };
  try {
    // PS-02: atomic daily-cap reservation + journal insert when the store
    // supports it (production DB advisory lock); put() is test-only fallback.
    if (typeof store.reserve === "function") {
      const r = await store.reserve(intent, {
        ownerWallet: value.ownerWallet, amountUsd: value.amountUsd ?? null,
        maxDailyUsd: value.maxDailyUsd ?? null, now,
      });
      if (r && r.inserted === false && r.reason === "daily_cap") {
        return { ok: false, status: 403, code: "PROVIDER_SWAP_DAILY_CAP_EXCEEDED",
          error: "Amount exceeds the provider-swap daily cap.",
          orderCreated: false, retrySafe: true, intent: null };
      }
      if (r && r.inserted === false) {
        const winner = await store.get(key);
        if (winner) return duplicateResult(winner);
        throw new Error("provider swap reservation failed");
      }
    } else {
      await store.put(intent);
    }
  } catch (err) {
    const winner = await store.get(key);
    if (!winner) throw err;
    return duplicateResult(winner);
  }
  // R30 T2a: read back the journaled version so every transition below
  // CASes on expected state+version. A row already transitioned by a
  // concurrent duplicate is that duplicate's result, never re-driven.
  try {
    const journaled = await store.get(key);
    if (journaled && journaled.state !== "pending_submission")
      return duplicateResult(journaled);
    if (journaled?.version != null) intent.version = journaled.version;
  } catch { /* state-only CAS below still guards the transition */ }
  const casLoserResult = async () => {
    try { const w = await store.get(key); return w ? duplicateResult(w) : null; }
    catch { return null; }
  };
  // KS-03: fresh halt decision immediately before irreversible provider
  // submission, after journal reservation. No provider call when halted.
  // H2: gateProvider may be async (fresh env + live schema evidence);
  // awaiting a sync decision is a no-op. A throwing provider fails closed.
  let freshGate;
  try {
    freshGate = typeof gateProvider === "function" ? await gateProvider() : gate;
  } catch {
    freshGate = { allowed: false, code: "PROVIDER_SWAP_SCHEMA_UNVERIFIED",
      error: "Provider swap gate could not be re-verified; no exchange was created." };
  }
  if (!freshGate?.allowed) {
    const patch = { state: "failed_definite", providerError: "Halted before provider submission; no exchange was created." };
    const applied = await providerSwapCasUpdate(store, key, patch, casExpected(intent)).catch(() => false);
    if (!applied) { const loser = await casLoserResult(); if (loser) return loser; }
    return { ok: false, status: 503, code: freshGate?.code ?? "SPOT_KILL_SWITCH_ACTIVE",
      error: freshGate?.error ?? "Provider swap creation is halted.",
      orderCreated: false, retrySafe: true, intent: { ...intent, ...patch } };
  }
  // PS-R05: fixed-rate expiry rechecked after reservation, immediately
  // before submission. Expired = definite non-creation, never floating.
  if (!(Number(value.quoteExpiresAt) > Math.max(now, nowProvider()))) {
    const patch = { state: "failed_definite", providerError: "Fixed-rate quote expired before provider submission; no exchange was created." };
    const applied = await providerSwapCasUpdate(store, key, patch, casExpected(intent)).catch(() => false);
    if (!applied) { const loser = await casLoserResult(); if (loser) return loser; }
    return { ok: false, status: 422, code: "PROVIDER_SWAP_QUOTE_EXPIRED",
      error: patch.providerError, orderCreated: false, retrySafe: true, intent: { ...intent, ...patch } };
  }
  let created;
  try {
    created = await provider.create(value);
  } catch (err) {
    // F6: only explicit definite / 400,401,403,404,422 are definite.
    // 408/409/425/429/5xx/timeout may have created the exchange: unknown.
    const st = Number(err?.status);
    const definite = err?.definite === true || [400, 401, 403, 404, 422].includes(st);
    const patch = definite
      ? { state: "failed_definite", providerError: String(err?.message ?? "Provider rejected the exchange.").slice(0, 300) }
      : { state: "unknown_submission", providerError: "Provider submission outcome unknown; do not retry with a new key." };
    if (!await providerSwapCasUpdate(store, key, patch, casExpected(intent))) {
      const loser = await casLoserResult(); if (loser) return loser;
    }
    return { ok: false, status: definite ? 422 : 502,
      code: definite ? "PROVIDER_SWAP_REJECTED" : "PROVIDER_SWAP_UNKNOWN_SUBMISSION",
      // PS-06: only definite rejection asserts orderCreated:false.
      error: patch.providerError, orderCreated: definite ? false : "unknown", retrySafe: false,
      intent: { ...intent, ...patch } };
  }
  // Validate provider return BEFORE showing deposit instructions (F3/F7).
  const est = created.estimatedAmount == null ? null : Number(created.estimatedAmount);
  // PS-04 + PS-01: deposit instructions only when the provider response
  // echoes the immutable intent (recipient/refund/pair/amount) and a
  // fixed output at or above minReceived. Missing echo = unknown, withheld.
  const b = created.binding ?? {};
  const eq = (a, c) => a != null && String(a).toLowerCase() === String(c).toLowerCase();
  // PS-R01: exact network evidence required. SimpleSwap/Changelly ticker
  // IS the network binding (usdterc20 != usdt); ChangeNOW must echo both
  // networks. Generic symbols / missing fields never pass.
  const tickerFrom = venueTicker(value.venue, value.coinFrom, value.networkFrom);
  const tickerTo = venueTicker(value.venue, value.coinTo, value.networkTo);
  const pairOk = value.venue === "changenow"
    ? eq(b.from, value.coinFrom) && eq(b.to, value.coinTo)
    : eq(b.from, tickerFrom) && eq(b.to, tickerTo);
  const networkOk = value.venue === "changenow"
    ? eq(b.networkFrom, venueNetwork(value.venue, value.coinFrom, value.networkFrom))
      && eq(b.networkTo, venueNetwork(value.venue, value.coinTo, value.networkTo))
    : (b.networkFrom == null || eq(b.networkFrom, value.networkFrom))
      && (b.networkTo == null || eq(b.networkTo, value.networkTo));
  const bindingOk = providerAddressEqual(b.recipient, value.recipient, value.networkTo)
    && providerAddressEqual(b.refundAddress, value.refundAddress, value.networkFrom)
    && pairOk && networkOk
    && b.amountFrom != null && Math.abs(Number(b.amountFrom) - Number(value.amount)) <= Math.max(1e-12, Number(value.amount) * 1e-9);
  if (!created.providerId || !validateProviderAddress(created.depositAddress, value.networkFrom)
      || !(est >= value.minReceived) || !bindingOk) {
    const patch = { state: "unknown_submission",
      providerId: created.providerId ? String(created.providerId) : null,
      providerError: "Provider return failed validation; deposit instructions withheld pending reconciliation." };
    if (!await providerSwapCasUpdate(store, key, patch, casExpected(intent))) {
      const loser = await casLoserResult(); if (loser) return loser;
    }
    return { ok: false, status: 502, code: "PROVIDER_SWAP_PROVIDER_RETURN_INVALID",
      error: patch.providerError, orderCreated: "unknown", retrySafe: false,
      intent: { ...intent, ...patch, depositAddress: null } };
  }
  // PS-R04: persist validated provider-returned fixed output, not estimate.
  const patch = { state: "created", providerId: String(created.providerId),
    depositAddress: String(created.depositAddress),
    depositExtraId: created.depositExtraId ?? null, acceptedOutput: est };
  let createdApplied;
  try { createdApplied = await providerSwapCasUpdate(store, key, patch, casExpected(intent)); } catch {
    // Crash/update window (F6): exchange exists, journal still pending.
    // Withhold deposit, never retry; reconciler/operator resolves by key.
    return { ok: false, status: 502, code: "PROVIDER_SWAP_UNKNOWN_SUBMISSION",
      error: "Exchange may exist but journal update failed; do not retry with a new key.",
      orderCreated: "unknown", retrySafe: false, intent: { ...intent, providerId: patch.providerId, depositAddress: null } };
  }
  if (!createdApplied) {
    // CAS loser: a concurrent transition won; never overwrite it and
    // never disclose deposit instructions from the losing patch.
    const loser = await casLoserResult();
    if (loser) return loser;
    return { ok: false, status: 502, code: "PROVIDER_SWAP_UNKNOWN_SUBMISSION",
      error: "Journal transition lost to a concurrent update; do not retry with a new key.",
      orderCreated: "unknown", retrySafe: false,
      intent: { ...intent, providerId: patch.providerId, depositAddress: null } };
  }
  return { ok: true, status: 201, code: null, error: null, orderCreated: true, retrySafe: false, intent: { ...intent, ...patch } };
}

/** Status is bound to the recorded intent: unknown key/id pairs 404. */
export async function getProviderSwapStatus({ store, provider, idempotencyKey, providerId, ownerWallet, verifyEvmTransfer }) {
  const owner = String(ownerWallet ?? "").trim().toLowerCase();
  const key = owner ? `${owner}:${String(idempotencyKey ?? "")}` : String(idempotencyKey ?? "");
  const intent = await store.get(key);
  if (intent && owner && intent.ownerWallet && intent.ownerWallet !== owner) {
    return { ok: false, status: 404, code: "PROVIDER_SWAP_NOT_FOUND", error: "No recorded provider swap matches that key and provider id." };
  }
  if (!intent) {
    return { ok: false, status: 404, code: "PROVIDER_SWAP_NOT_FOUND", error: "No recorded provider swap matches that key and provider id." };
  }
  const suppliedId = String(providerId ?? "");
  // PS-R02: owner+key journal recovery works without a provider id (lost
  // response / failed journal update). Unresolved stays non-retryable;
  // deposit instructions only ever come from a created intent.
  if (!intent.providerId || !suppliedId) {
    return { ok: true, status: 200, intent, providerStatus: intent.state, recovery: true,
      terminal: isProviderSwapTerminalState(intent.state),
      funding: { allowed: false, reason: "fresh_provider_status_required",
        expiresAt: Number.isFinite(Number(intent.quoteExpiresAt)) ? Number(intent.quoteExpiresAt) : null } };
  }
  if (intent.providerId !== suppliedId) {
    return { ok: false, status: 404, code: "PROVIDER_SWAP_NOT_FOUND", error: "No recorded provider swap matches that key and provider id." };
  }
  const live = await provider.status(intent.providerId);
  // H3: an unbound status response (missing/mismatched exchange id) is
  // unknown for every purpose — funding, display and terminal close.
  const idBound = live != null
    && String(live.providerId ?? "").trim() === String(intent.providerId).trim();
  const providerStatus = idBound ? (live?.status ?? "unknown") : "unknown";
  // PS-R09: a provider-confirmed terminal status closes exposure. If the
  // journal update fails, exposure is retained (fail safe) and funding
  // stays blocked by the non-fundable status.
  let reconciliation = providerSwapPayoutReconciliation(intent, idBound ? live : null);
  if (!idBound && live != null) {
    reconciliation = { ...reconciliation,
      reason: live.providerId == null ? "provider_id_missing" : "provider_id_mismatch" };
  }
  // R30 T2a duplicate terminal callback: an already-terminal journal
  // row is idempotent — a later conflicting provider word never
  // reopens or overwrites it, and its evidence is not re-claimed.
  if (isProviderSwapTerminalState(intent.state)
      && reconciliation.terminalState
      && reconciliation.terminalState !== intent.state) {
    reconciliation = { ...reconciliation, terminalState: null,
      payoutVerified: false, refundVerified: false,
      payoutProviderReported: false, refundProviderReported: false,
      evidence: null, reason: "already_terminal" };
  }
  // R30 T2a: refund closure binds to the original deposit — without a
  // journaled deposit address there is no deposit to bind to, so the
  // failure stays exposure-open/retryable, never terminal.
  if (reconciliation.terminalState === "terminal_failed"
      && !intent.depositAddress) {
    reconciliation = { ...reconciliation, terminalState: null,
      reason: "refund_deposit_unbound" };
  }
  // H3: EVM payout/refund legs close exposure only with on-chain proof
  // (receipt success, exact recipient, amount >= floor, confirmations;
  // see providerStatusEvidence.evaluateEvmTransferEvidence). Provider
  // strings alone retain exposure. Batch-1 pairs are all Ethereum
  // mainnet; an EVM leg without a verified mainnet asset identity, or
  // without an injected verifier, fails closed. Non-EVM legs never terminal-close (B3 below).
  let onchain = null;
  if (reconciliation.terminalState) {
    const isPayout = reconciliation.terminalState === "terminal_settled";
    const legNetwork = isPayout ? intent.networkTo : intent.networkFrom;
    if (EVM_NETWORKS.has(String(legNetwork ?? "").trim().toUpperCase())) {
      const identity = providerAssetIdentity(intent.venue,
        isPayout ? intent.coinTo : intent.coinFrom, legNetwork);
      const prefix = isPayout ? "payout" : "refund";
      if (!identity || identity.chainId !== 1) {
        onchain = { ok: false, reason: `${prefix}_onchain_unsupported_chain` };
      } else if (typeof verifyEvmTransfer !== "function") {
        onchain = { ok: false, reason: `${prefix}_onchain_unverified` };
      } else {
        try {
          onchain = await verifyEvmTransfer({
            kind: isPayout ? "payout" : "refund",
            txHash: reconciliation.evidence.tx,
            recipient: reconciliation.evidence.address,
            // Payout floor is the signed minReceived; refund floor is
            // funded-minus-capped-fee (R30 T2a), so on-chain proof must
            // cover the original deposit less the approved fee, not
            // merely the provider-reported refund number.
            minAmount: isPayout ? intent.minReceived
              : reconciliation.evidence.refundExpectedMin
                ?? reconciliation.refundAmount,
            identity, intent,
            // B1: self-dealing senders + pre-intent replay never prove.
            forbiddenSenders: [reconciliation.evidence.address,
              intent.ownerWallet, intent.recipient, intent.refundAddress]
              .filter(Boolean),
            notBeforeMs: intent.createdAt ?? null,
          });
        } catch { onchain = { ok: false, reason: `${prefix}_onchain_lookup_failed` }; }
        if (!onchain?.ok) {
          onchain = { ok: false,
            reason: onchain?.reason ?? `${prefix}_onchain_unverified` };
        }
      }
      if (onchain.ok) {
        reconciliation = { ...reconciliation, onchainVerified: true,
          evidence: { ...reconciliation.evidence, onchainVerified: true,
            onchainAmountRaw: onchain.amountRaw ?? null,
            onchainConfirmations: onchain.confirmations ?? null } };
      } else {
        reconciliation = { ...reconciliation, terminalState: null,
          reason: onchain.reason };
      }
    }
  }
  // R31 T2b B3: non-EVM legs have no chain verifier, so provider
  // strings alone never terminal-close (legacy/future-widen rows stay
  // exposure-open for operator reconciliation).
  if (reconciliation.terminalState) {
    const legNetwork = reconciliation.terminalState === "terminal_settled"
      ? intent.networkTo : intent.networkFrom;
    if (!EVM_NETWORKS.has(String(legNetwork ?? "").trim().toUpperCase())) {
      reconciliation = { ...reconciliation, terminalState: null,
        payoutVerified: false, refundVerified: false, onchainVerified: false,
        reason: "non_evm_terminal_unverified" };
    }
  }
  // R31 T2b B1 uniqueness: one settlement tx closes at most one
  // intent, across both legs. No finder = cannot prove = fail closed.
  // The DB unique index (migration 0014) is the cross-process backstop.
  if (reconciliation.terminalState
      && !isProviderSwapTerminalState(intent.state)) {
    const tx = reconciliation.evidence?.tx ?? null;
    if (typeof store.findBySettlementTx !== "function" || !tx) {
      reconciliation = { ...reconciliation, terminalState: null,
        payoutVerified: false, refundVerified: false, onchainVerified: false,
        reason: "settlement_tx_uniqueness_unverified" };
    } else {
      let claimed = null;
      try { claimed = await store.findBySettlementTx(tx, key); }
      catch { claimed = undefined; }
      if (claimed === undefined) {
        reconciliation = { ...reconciliation, terminalState: null,
          payoutVerified: false, refundVerified: false, onchainVerified: false,
          reason: "settlement_tx_uniqueness_unverified" };
      } else if (claimed && claimed.idempotencyKey !== key) {
        reconciliation = { ...reconciliation, terminalState: null,
          payoutVerified: false, refundVerified: false, onchainVerified: false,
          payoutProviderReported: false, refundProviderReported: false,
          evidence: null, reason: "settlement_tx_already_claimed" };
      }
    }
  }
  const terminalState = reconciliation.terminalState;
  let current = intent;
  if (terminalState && !isProviderSwapTerminalState(intent.state)) {
    // PS-PAY-02: settlement evidence is persisted with the terminal
    // state, never discarded; exposure closes only on journal success.
    const patch = { state: terminalState,
      payoutTx: reconciliation.payoutTx, payoutAmount: reconciliation.payoutAmount,
      refundTx: reconciliation.refundTx, refundAmount: reconciliation.refundAmount,
      settlementStatus: providerStatus,
      settlementVerifiedAt: Date.now() };
    try {
      // R30 T2a CAS on expected state+version: duplicate/concurrent
      // terminal callbacks race here; exactly one applies, the loser
      // is a no-op and reports the winner's recorded state/evidence.
      const applied = await providerSwapCasUpdate(
        store, key, patch, casExpected(intent));
      if (applied) {
        current = { ...intent, ...patch };
      } else {
        const winner = await store.get(key).catch(() => null);
        if (winner) {
          current = winner;
          const winnerTx = terminalState === "terminal_settled"
            ? winner.payoutTx : winner.refundTx;
          if (winner.state !== terminalState
              || (winnerTx != null && reconciliation.evidence?.tx != null
                && !providerTxHashesEqual(winnerTx, intent.networkFrom,
                  reconciliation.evidence.tx, intent.networkFrom))) {
            reconciliation = { ...reconciliation,
              payoutVerified: false, refundVerified: false,
              payoutProviderReported: false, refundProviderReported: false,
              onchainVerified: false, evidence: null,
              reason: "already_terminal" };
          }
        }
      }
    } catch (err) {
      // B1: DB unique-index race loser is labelled, never verified.
      if (String(err?.code ?? "") === "23505"
          || /settlement_tx|already_claimed/.test(String(err?.message ?? ""))) {
        reconciliation = { ...reconciliation, terminalState: null,
          payoutVerified: false, refundVerified: false,
          payoutProviderReported: false, refundProviderReported: false,
          onchainVerified: false, evidence: null,
          reason: "settlement_tx_already_claimed" };
      }
      /* retain exposure until journal confirms terminal */
    }
  }
  // H3 labelling: payoutVerified/refundVerified to callers mean
  // on-chain verified (EVM) — provider-reported-only closure (non-EVM)
  // reports payoutProviderReported/refundProviderReported with
  // evidenceSource "provider_reported" and verified=false.
  const evmLeg = EVM_NETWORKS.has(String(
    (reconciliation.evidence?.kind === "refund"
      ? intent.networkFrom : intent.networkTo) ?? "").trim().toUpperCase());
  const terminalNow = isProviderSwapTerminalState(current.state);
  return { ok: true, status: 200, intent: current, providerStatus,
    terminal: terminalNow,
    // R30 T2a: unverified failure/settlement is exposure-open and
    // retryable (re-poll), never terminal.
    exposureOpen: !terminalNow,
    retryable: !terminalNow,
    payoutVerified: Boolean(reconciliation.payoutProviderReported
      && evmLeg && reconciliation.onchainVerified),
    refundVerified: Boolean(reconciliation.refundProviderReported
      && evmLeg && reconciliation.onchainVerified),
    payoutProviderReported: reconciliation.payoutProviderReported,
    refundProviderReported: reconciliation.refundProviderReported,
    evidenceSource: reconciliation.evidenceSource,
    onchainVerified: reconciliation.onchainVerified,
    payoutReason: reconciliation.reason,
    settlementEvidence: reconciliation.evidence,
    funding: providerSwapFundingDecision(current, providerStatus) };
}

/** Test-only store. Production requires a durable, atomic journal. */
export function createMemoryProviderSwapStore() {
  const rows = new Map();
  const seed = (intent) => ({ ...intent,
    version: intent.version ?? 1, updatedAt: intent.updatedAt ?? Date.now() });
  return {
    async get(key) { const r = rows.get(key); return r ? { ...r } : null; },
    // B1: any intent (either leg) already claiming this settlement tx.
    async findBySettlementTx(tx, excludeKey) {
      for (const r of rows.values()) {
        if (excludeKey && r.idempotencyKey === excludeKey) continue;
        if (providerTxHashesEqual(r.payoutTx, r.networkTo, tx, r.networkTo)
            || providerTxHashesEqual(r.refundTx, r.networkFrom, tx, r.networkFrom))
          return { ...r };
      }
      return null;
    },
    async put(intent) {
      if (rows.has(intent.idempotencyKey)) throw new Error("duplicate idempotency key");
      rows.set(intent.idempotencyKey, seed(intent));
    },
    // R30 T2a CAS: expected state+version must match or no-op (false).
    // Check+set is synchronous, atomic under JS run-to-completion.
    async update(key, patch, expected) {
      // B1 atomic (sync) cross-intent settlement-tx uniqueness scan.
      const claimTx = patch.payoutTx ?? patch.refundTx ?? null;
      if (claimTx) {
        for (const r of rows.values()) {
          if (r.idempotencyKey === key) continue;
          if (providerTxHashesEqual(r.payoutTx, r.networkTo, claimTx, r.networkTo)
              || providerTxHashesEqual(r.refundTx, r.networkFrom, claimTx, r.networkFrom)) {
            const err = new Error("settlement_tx_already_claimed");
            err.code = "23505"; throw err;
          }
        }
      }
      const current = rows.get(key);
      if (expected) {
        if (!current) return false;
        if (expected.state != null && current.state !== expected.state)
          return false;
        if (expected.version != null && current.version !== expected.version)
          return false;
      }
      rows.set(key, { ...current, ...patch,
        version: (current?.version ?? 0) + 1, updatedAt: Date.now() });
      return true;
    },
    // Synchronous check+insert: atomic under JS run-to-completion (PS-02).
    async reserve(intent, { ownerWallet, amountUsd, maxDailyUsd, now }) {
      if (rows.has(intent.idempotencyKey)) return { inserted: false, reason: "duplicate" };
      if (maxDailyUsd != null) {
        let used = 0, outstanding = 0;
        for (const r of rows.values()) {
          if (r.ownerWallet !== ownerWallet) continue;
          // PS-R03/PS-R09: unsettled exposure (incl. created) never ages
          // out of its cap; only a definite terminal state releases it.
          if (isProviderSwapExposureState(r.state)) outstanding += Number(r.amountUsd ?? 0);
          if (r.state !== "failed_definite" && r.createdAt >= now - 24 * 60 * 60 * 1000) used += Number(r.amountUsd ?? 0);
        }
        if (used + Number(amountUsd ?? 0) > Number(maxDailyUsd)
            || outstanding + Number(amountUsd ?? 0) > Number(maxDailyUsd)) return { inserted: false, reason: "daily_cap" };
      }
      rows.set(intent.idempotencyKey, seed(intent));
      return { inserted: true };
    },
  };
}
