/**
 * spotTradingFlags.mjs — Tranche 3B spot-trading readiness flags.
 *
 * Single source of truth for the three separately-controlled spot money
 * paths, the emergency kill switch, and the staged-rollout order limits.
 * Pure functions over an env-shaped object so behavioural tests can drive
 * every negative control without a server or a database.
 *
 * Fail-closed contract (same convention as EVM_ORDERBOOK_MATCHING_ENABLED):
 * a capability is enabled ONLY when its env var is exactly "true".
 * Unset, "false", "1", "TRUE", "yes", whitespace — all mean OFF.
 *
 *   TRADING_ENABLED            spot order entry / internal spot execution
 *   DEPOSIT_CREDITING_ENABLED  crediting deposits to the internal ledger
 *   WITHDRAWALS_ENABLED        creating / processing withdrawals
 *   TRADING_KILL_SWITCH        "true" blocks all three, whatever the
 *                              individual flags say (emergency stop)
 *
 * These flags are an ADDITIONAL gate. They never resurrect a path that is
 * hard-disabled in code (CR-1 futures/staking/LP/P2P, the removed exchange
 * deposit endpoints, internal reference-price swaps, paused watchers):
 * flipping a flag to "true" lets a request reach those handlers, which
 * still refuse on their own. Re-enabling any of those needs its own
 * reviewed change, not an env flip.
 *
 * Exit paths are deliberately NOT gated: order cancellation, withdrawal
 * cancellation/refund, and read endpoints stay reachable while trading is
 * off or the kill switch is on, so users can always unwind.
 */

export const SPOT_FLAG_ENV = {
  trading: "TRADING_ENABLED",
  depositCrediting: "DEPOSIT_CREDITING_ENABLED",
  withdrawals: "WITHDRAWALS_ENABLED",
};
export const SPOT_KILL_SWITCH_ENV = "TRADING_KILL_SWITCH";

/** Default per-order notional cap (quote-asset units) when trading is on. */
export const SPOT_DEFAULT_MAX_ORDER_NOTIONAL = "1000";

const DISABLED_CODE = {
  trading: "SPOT_TRADING_DISABLED",
  depositCrediting: "DEPOSIT_CREDITING_DISABLED",
  withdrawals: "WITHDRAWALS_DISABLED",
};
const DISABLED_MESSAGE = {
  trading: "Spot trading is disabled. Order entry is not enabled on this server.",
  depositCrediting: "Deposit crediting is disabled. Deposits are not being credited to the internal ledger.",
  withdrawals: "Withdrawals are disabled. New withdrawals are not being accepted or processed.",
};

function flagOn(env, name) {
  return env?.[name] === "true";
}

export function spotKillSwitchActive(env = {}) {
  return flagOn(env, SPOT_KILL_SWITCH_ENV);
}

/**
 * Decide whether one capability may proceed.
 * Returns { allowed, capability, flagEnabled, killSwitch, code, error }.
 */
export function spotGateDecision(capability, env = {}) {
  if (!Object.hasOwn(SPOT_FLAG_ENV, capability)) {
    // Unknown capability is a programming error; fail closed, never open.
    return {
      allowed: false,
      capability,
      flagEnabled: false,
      killSwitch: spotKillSwitchActive(env),
      code: "SPOT_GATE_UNKNOWN_CAPABILITY",
      error: "Unknown spot capability; refusing.",
    };
  }
  const killSwitch = spotKillSwitchActive(env);
  const flagEnabled = flagOn(env, SPOT_FLAG_ENV[capability]);
  if (killSwitch) {
    return {
      allowed: false,
      capability,
      flagEnabled,
      killSwitch,
      code: "SPOT_KILL_SWITCH_ACTIVE",
      error: "The spot trading kill switch is active. Trading, deposit crediting and withdrawals are halted.",
    };
  }
  if (!flagEnabled) {
    return {
      allowed: false,
      capability,
      flagEnabled,
      killSwitch,
      code: DISABLED_CODE[capability],
      error: DISABLED_MESSAGE[capability],
    };
  }
  return { allowed: true, capability, flagEnabled, killSwitch, code: null, error: null };
}

/** Operator-visible status. Counts only for allowlists; never echoes wallets. */
export function spotReadinessStatus(env = {}) {
  const caps = {};
  for (const capability of Object.keys(SPOT_FLAG_ENV)) {
    const d = spotGateDecision(capability, env);
    caps[capability] = {
      env: SPOT_FLAG_ENV[capability],
      flagEnabled: d.flagEnabled,
      allowed: d.allowed,
      code: d.code,
    };
  }
  const limits = parseSpotLimitConfig(env);
  return {
    killSwitch: { env: SPOT_KILL_SWITCH_ENV, active: spotKillSwitchActive(env) },
    capabilities: caps,
    limits: limits.error
      ? { valid: false, error: limits.error }
      : {
          valid: true,
          maxOrderNotional: limits.maxOrderNotional,
          perPairOverrides: Object.keys(limits.perPair).length,
          perUserOverrides: Object.keys(limits.perUser).length,
          pairAllowlistSize: limits.pairAllowlist.length,
          userAllowlistSize: limits.userAllowlist.length,
        },
    note: "Flags default off and never resurrect hard-disabled paths (CR-1 futures/staking/LP/P2P, removed deposit endpoints, paused watchers).",
  };
}

// ── Route classification ────────────────────────────────────────────────────
// Exact spot money-mutation routes. Anything not listed is not gated by
// these flags (reads, challenges, cancels/refunds, provider-backed swaps
// where the user settles with the third-party provider, and unrelated
// products keep their own controls). Internal-ledger execution siblings
// are listed even where a handler-level hard disable also exists, so the
// flag state is observable and defence is layered.

const TRADING_ROUTES = [
  /^\/orders$/,
  /^\/orders\/(oco|trailing-stop|twap|iceberg)$/,
  /^\/orders\/[^/]+\/(retry-prepare|retry-sync)$/,
  /^\/trade\/exchange$/,
  /^\/trade\/exchange\/advanced$/,
  /^\/swap$/,
  /^\/universal-liquidity\/execute$/,
];
const DEPOSIT_CREDITING_ROUTES = [
  /^\/deposit\/(verify|sweep-wallet|bsv-verify|solana-verify)$/,
  /^\/trade\/wallet\/settle$/,
  // Lightning router is mounted under /lightning and also declares
  // /lightning/* paths, so both spellings reach the handler.
  /^\/(lightning\/)?lightning\/invoice$/,
  /^\/(lightning\/)?lightning\/invoice\/[0-9a-f]{64}\/claim$/,
];
const WITHDRAWAL_ROUTES = [
  /^\/withdrawals$/,
  /^\/withdraw$/,
  /^\/admin\/withdrawals\/[^/]+\/retry$/,
  /^\/admin\/retry-pending-withdrawals$/,
  /^\/(lightning\/)?lightning\/withdraw$/,
];
const WITHDRAWAL_STATUS_ROUTES = [
  /^\/withdrawals\/[^/]+$/,
  /^\/admin\/withdrawals\/[^/]+\/status$/,
];

export function normalizeSpotPath(path) {
  let p = String(path ?? "/").toLowerCase();
  p = p.replace(/\/{2,}/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p || "/";
}

/**
 * Map a request to the capability it needs, or null when these flags do
 * not gate it. Withdrawal status changes are gated only when they move a
 * withdrawal toward payout (processing/completed); cancellation/refund
 * always stays reachable.
 */
export function classifySpotRoute(method, path, body) {
  const m = String(method ?? "").toUpperCase();
  const p = normalizeSpotPath(path);
  if (m === "POST") {
    if (p === "/orders/recover-evm" && body?.activateOrderKey !== undefined) return "trading";
    if (TRADING_ROUTES.some((re) => re.test(p))) return "trading";
    if (DEPOSIT_CREDITING_ROUTES.some((re) => re.test(p))) return "depositCrediting";
    if (WITHDRAWAL_ROUTES.some((re) => re.test(p))) return "withdrawals";
  }
  if (m === "PATCH" && WITHDRAWAL_STATUS_ROUTES.some((re) => re.test(p))) {
    const status = String(body?.status ?? "").toLowerCase();
    if (status === "processing" || status === "completed") return "withdrawals";
  }
  return null;
}

/**
 * Express-shaped gate middleware. Mounted ahead of every router so a
 * blocked request never reaches a handler, a signature check that could
 * consume a nonce, or the database. `envProvider` is read per request so
 * an operator env change + restart is the only way state changes, and
 * tests can drive each state.
 */
export function spotReadinessGate(envProvider = () => process.env) {
  return (req, res, next) => {
    const capability = classifySpotRoute(req.method, req.path, req.body);
    if (!capability) return next();
    const decision = spotGateDecision(capability, envProvider());
    if (decision.allowed) return next();
    return res.status(503).json({ code: decision.code, error: decision.error });
  };
}

// ── Priced-pair check ───────────────────────────────────────────────────────
// A spot order may only be placed on a pair the server itself prices:
// an active, enabled market row whose base/quote match the symbol and
// whose lastPrice is a positive decimal. Anything else fails closed
// before any funding lock, so no order can rest on an unpriced pair.

const DECIMAL_RE = /^\d+(\.\d+)?$/;

export function parseDecimalToRaw(value, decimals = 18) {
  const text = String(value ?? "").trim();
  if (!DECIMAL_RE.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals) return null;
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

export function formatRawDecimal(raw, decimals = 18) {
  const scale = 10n ** BigInt(decimals);
  const whole = raw / scale;
  const frac = (raw % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export function normalizePairSymbol(value) {
  const text = String(value ?? "").trim().toUpperCase();
  const symbol = text.includes("/") ? text : text.replace("-", "/");
  return /^[A-Z0-9][A-Z0-9._-]{0,23}\/[A-Z0-9][A-Z0-9._-]{0,23}$/.test(symbol) ? symbol : null;
}

export function evaluatePricedPair(market, symbol) {
  const normalized = normalizePairSymbol(symbol);
  if (!normalized) return { ok: false, code: "PAIR_NOT_PRICED", error: "Invalid pair symbol." };
  if (!market) {
    return { ok: false, code: "PAIR_NOT_PRICED", error: `Pair ${normalized} is not a priced market on this server.` };
  }
  const [base, quote] = normalized.split("/");
  if (
    String(market.symbol ?? "").toUpperCase() !== normalized ||
    String(market.baseAsset ?? "").toUpperCase() !== base ||
    String(market.quoteAsset ?? "").toUpperCase() !== quote
  ) {
    return { ok: false, code: "PAIR_NOT_PRICED", error: `Pair ${normalized} does not match the server market definition.` };
  }
  if (market.status !== "active" || market.enabled !== true) {
    return { ok: false, code: "PAIR_NOT_ENABLED", error: `Pair ${normalized} is not enabled for spot trading.` };
  }
  // Only native spot markets are server-priced orderbook pairs. Provider
  // listings (simpleswap/letsexchange), futures and catalog rows carry
  // reference prices that must never back a spot order.
  if (market.type !== "spot") {
    return { ok: false, code: "PAIR_NOT_PRICED", error: `Pair ${normalized} is not a native spot market.` };
  }
  const lastPriceRaw = parseDecimalToRaw(market.lastPrice);
  if (lastPriceRaw === null || lastPriceRaw <= 0n) {
    return { ok: false, code: "PAIR_NOT_PRICED", error: `Pair ${normalized} has no server price.` };
  }
  return { ok: true, code: null, error: null, symbol: normalized, lastPrice: formatRawDecimal(lastPriceRaw) };
}

// ── Staged-rollout limits ───────────────────────────────────────────────────
// Per-order notional caps in quote-asset units, evaluated with exact
// decimal arithmetic. Layers combine by minimum, so a per-pair or
// per-user override can only tighten the global cap for that slice of
// the rollout (an override above the global cap has no loosening effect
// unless the global cap is raised too — deliberate).
//
//   SPOT_MAX_ORDER_NOTIONAL            default 1000; "0" = explicitly unlimited
//   SPOT_PER_PAIR_MAX_ORDER_NOTIONAL   "BTC/USDT=250,ETH/USDT=100"
//   SPOT_PER_USER_MAX_ORDER_NOTIONAL   "0xabc…=50,1Boat…=50" (case-insensitive)
//   SPOT_TRADING_PAIR_ALLOWLIST        "BTC/USDT,ETH/USDT" (empty = all priced pairs)
//   SPOT_TRADING_USER_ALLOWLIST        "0xabc…,…"          (empty = all users)
//
// Malformed limit config fails closed: a typo must never silently widen
// or drop a cap during a limited rollout.

function parseCapValue(text) {
  const raw = parseDecimalToRaw(text);
  return raw; // null when malformed; 0n means explicitly unlimited
}

function parseCapMap(text, normalizeKey, label) {
  const map = {};
  if (text == null || String(text).trim() === "") return { map };
  for (const entry of String(text).split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) return { error: `${label} contains an empty entry.` };
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return { error: `${label} entry "${trimmed}" is not key=cap.` };
    const key = normalizeKey(trimmed.slice(0, eq));
    if (!key) return { error: `${label} entry "${trimmed}" has an invalid key.` };
    const cap = parseCapValue(trimmed.slice(eq + 1).trim());
    if (cap === null) return { error: `${label} entry "${trimmed}" has an invalid cap.` };
    if (Object.hasOwn(map, key)) return { error: `${label} repeats key "${key}".` };
    map[key] = cap;
  }
  return { map };
}

function parseAllowlist(text, normalizeKey, label) {
  if (text == null || String(text).trim() === "") return { list: [] };
  const list = [];
  for (const entry of String(text).split(",")) {
    const key = normalizeKey(entry);
    if (!key) return { error: `${label} entry "${entry.trim()}" is invalid.` };
    if (!list.includes(key)) list.push(key);
  }
  return { list };
}

export function parseSpotLimitConfig(env = {}) {
  const globalText = env.SPOT_MAX_ORDER_NOTIONAL;
  const maxOrderNotionalRaw =
    globalText == null || String(globalText).trim() === ""
      ? parseCapValue(SPOT_DEFAULT_MAX_ORDER_NOTIONAL)
      : parseCapValue(String(globalText).trim());
  if (maxOrderNotionalRaw === null) {
    return { error: "SPOT_MAX_ORDER_NOTIONAL is not a valid non-negative decimal." };
  }
  const perPair = parseCapMap(env.SPOT_PER_PAIR_MAX_ORDER_NOTIONAL, normalizePairSymbol, "SPOT_PER_PAIR_MAX_ORDER_NOTIONAL");
  if (perPair.error) return { error: perPair.error };
  const perUser = parseCapMap(
    env.SPOT_PER_USER_MAX_ORDER_NOTIONAL,
    (v) => String(v ?? "").trim().toLowerCase() || null,
    "SPOT_PER_USER_MAX_ORDER_NOTIONAL",
  );
  if (perUser.error) return { error: perUser.error };
  const pairAllowlist = parseAllowlist(env.SPOT_TRADING_PAIR_ALLOWLIST, normalizePairSymbol, "SPOT_TRADING_PAIR_ALLOWLIST");
  if (pairAllowlist.error) return { error: pairAllowlist.error };
  const userAllowlist = parseAllowlist(
    env.SPOT_TRADING_USER_ALLOWLIST,
    (v) => String(v ?? "").trim().toLowerCase() || null,
    "SPOT_TRADING_USER_ALLOWLIST",
  );
  if (userAllowlist.error) return { error: userAllowlist.error };
  return {
    error: null,
    maxOrderNotionalRaw,
    maxOrderNotional: maxOrderNotionalRaw === 0n ? "unlimited" : formatRawDecimal(maxOrderNotionalRaw),
    perPair: perPair.map,
    perUser: perUser.map,
    pairAllowlist: pairAllowlist.list,
    userAllowlist: userAllowlist.list,
  };
}

/**
 * Evaluate rollout allowlists + notional caps for one order.
 * `price` must be the server-side effective price (signed limit/stop
 * price, or the server market price for market orders) — never a
 * client-supplied valuation. Quantity/price are decimal strings.
 */
export function evaluateOrderLimits({ symbol, walletAddress, quantity, price } = {}, env = {}) {
  const config = parseSpotLimitConfig(env);
  if (config.error) {
    return { allowed: false, code: "SPOT_LIMIT_CONFIG_INVALID", error: `Spot limit configuration is invalid: ${config.error}` };
  }
  const normalized = normalizePairSymbol(symbol);
  if (!normalized) return { allowed: false, code: "PAIR_NOT_PRICED", error: "Invalid pair symbol." };
  const user = String(walletAddress ?? "").trim().toLowerCase();
  if (!user) return { allowed: false, code: "SPOT_USER_REQUIRED", error: "A wallet address is required." };
  if (config.pairAllowlist.length && !config.pairAllowlist.includes(normalized)) {
    return { allowed: false, code: "PAIR_NOT_IN_ROLLOUT", error: `Pair ${normalized} is not in the current spot rollout.` };
  }
  if (config.userAllowlist.length && !config.userAllowlist.includes(user)) {
    return { allowed: false, code: "USER_NOT_IN_ROLLOUT", error: "This wallet is not in the current spot rollout." };
  }
  const quantityRaw = parseDecimalToRaw(quantity);
  const priceRaw = parseDecimalToRaw(price);
  if (quantityRaw === null || quantityRaw <= 0n || priceRaw === null || priceRaw <= 0n) {
    return { allowed: false, code: "SPOT_ORDER_NOTIONAL_INVALID", error: "Order quantity and server price must be positive decimals." };
  }
  const notionalRaw = (quantityRaw * priceRaw) / 10n ** 18n;
  const caps = [config.maxOrderNotionalRaw];
  if (Object.hasOwn(config.perPair, normalized)) caps.push(config.perPair[normalized]);
  if (Object.hasOwn(config.perUser, user)) caps.push(config.perUser[user]);
  const finiteCaps = caps.filter((c) => c > 0n);
  const effectiveCapRaw = finiteCaps.length ? finiteCaps.reduce((a, b) => (a < b ? a : b)) : null;
  const notional = formatRawDecimal(notionalRaw);
  if (effectiveCapRaw !== null && notionalRaw > effectiveCapRaw) {
    return {
      allowed: false,
      code: "SPOT_ORDER_LIMIT_EXCEEDED",
      error: `Order notional ${notional} exceeds the current spot limit of ${formatRawDecimal(effectiveCapRaw)} (quote units).`,
      notional,
      limit: formatRawDecimal(effectiveCapRaw),
    };
  }
  return {
    allowed: true,
    code: null,
    error: null,
    notional,
    limit: effectiveCapRaw === null ? "unlimited" : formatRawDecimal(effectiveCapRaw),
  };
}

/** Strict, finite, explicitly approved wallet-to-wallet pilot envelope. */
export function spotPilotDecision(env = {}) {
  const gate = spotGateDecision("trading", env);
  if (!gate.allowed) return gate;
  if (env.TRADING_KILL_SWITCH !== "false" || env.EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED !== "true") {
    return { allowed: false, code: "SPOT_PILOT_NOT_APPROVED", error: "Explicit mainnet approval and an explicit off kill switch are required." };
  }
  if (env.DEPOSIT_CREDITING_ENABLED === "true" || env.WITHDRAWALS_ENABLED === "true") {
    return { allowed: false, code: "SPOT_PILOT_LEDGER_ENABLED", error: "Ledger deposits and withdrawals must remain disabled for this wallet-only pilot." };
  }
  const config = parseSpotLimitConfig(env);
  if (config.error || !String(env.SPOT_MAX_ORDER_NOTIONAL ?? "").trim() || !config.maxOrderNotionalRaw || !config.pairAllowlist?.length || !config.userAllowlist?.length) {
    return { allowed: false, code: "SPOT_PILOT_LIMITS_REQUIRED", error: "Explicit finite nonzero notional cap and nonempty wallet/pair allowlists are required." };
  }
  return { allowed: true, code: null, error: null };
}
