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
 *                              individual flags say (emergency stop).
 *                              Only exactly "false" releases the halt;
 *                              unset/malformed fail closed. An operator who typed
 *                              "TRUE", "1", "yes", " true" or any other
 *                              ambiguous value intended to stop trading,
 *                              so every other present value is treated
 *                              as KILLED (re-audit 15 A6, fail-closed).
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

import { providerSwapPreflight } from "./providerSwapPreflight.mjs";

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

/**
 * Kill-switch parsing is deliberately asymmetric: enabling a capability
 * requires exactly "true", and releasing the emergency halt requires
 * exactly "false". Unset, "TRUE", "1", "yes", "on", " true", "", "0"
 * and garbage all fail closed as KILLED, never as live (KS-01).
 */
export function spotKillSwitchActive(env = {}) {
  return env?.[SPOT_KILL_SWITCH_ENV] !== "false";
}

/** True when the kill switch is active only because its value is ambiguous. */
export function spotKillSwitchAmbiguous(env = {}) {
  const value = env?.[SPOT_KILL_SWITCH_ENV];
  return value !== undefined && value !== "false" && value !== "true";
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

/**
 * Operator-visible status. Counts only for allowlists; never echoes wallets.
 * `options.relayerAddresses` (derived public addresses, never keys) is
 * required for the relayer broadcast flag to ever read allowed: an
 * unknown relayer fails closed (R30 T1).
 */
export function spotReadinessStatus(env = {}, options = {}) {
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
    killSwitch: {
      env: SPOT_KILL_SWITCH_ENV,
      active: spotKillSwitchActive(env),
      // An ambiguous value (not unset/"false"/"true") also kills; surface
      // that so the operator fixes the spelling instead of guessing.
      ambiguous: spotKillSwitchAmbiguous(env),
      explicit: env?.[SPOT_KILL_SWITCH_ENV] === "true" || env?.[SPOT_KILL_SWITCH_ENV] === "false",
      warning: env?.[SPOT_KILL_SWITCH_ENV] === undefined
        ? "TRADING_KILL_SWITCH is unset and fail-closed halted; set it explicitly to \"false\" (live) or \"true\" (halted)."
        : null,
    },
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
          distinctEvmPilotWallets: countDistinctEvmPilotWallets(limits.userAllowlist),
          distinctCounterpartiesRequired: 2,
          counterpartyWarning: countDistinctEvmPilotWallets(limits.userAllowlist) < 2
            ? "Only one distinct Ethereum pilot wallet is allowlisted; the escrow contract rejects self-matches, so fills cannot settle."
            : null,
          maxWalletAggregateNotional: limits.maxWalletAggregateNotional,
          maxSystemAggregateNotional: limits.maxSystemAggregateNotional,
        },
    execution: {
      orderbook: { allowed: caps.trading.allowed },
      // H2: no schema evidence in this sync status, so never allowed here;
      // the live decision additionally requires verified journal schema.
      providerSwap: { allowed: providerSwapExecutionDecision(env).allowed,
        code: providerSwapExecutionDecision(env).code, schemaVerified: false },
      stripe: {
        buy: { allowed: false },
        sell: { allowed: false },
        fulfillment: { allowed: false },
      },
      depositCrediting: { allowed: caps.depositCrediting.allowed },
      withdrawals: { allowed: caps.withdrawals.allowed },
      relayer: { broadcastAllowed: spotPilotDecision(env, options).allowed },
      watchers: { creditAllowed: caps.depositCrediting.allowed },
      reconciliation: { allowed: true },
    },
    note: "Flags default off and never resurrect hard-disabled paths (CR-1 futures/staking/LP/P2P, removed deposit endpoints, paused watchers).",
  };
}

// ── Route classification ────────────────────────────────────────────────────
// Exact spot money-mutation routes. Anything not listed is not gated by
// these flags (reads, challenges, cancels/refunds and unrelated products
// keep their own controls). Public provider-swap execution is separately
// hard-disabled below: pilot trading being on must never make arbitrary
// third-party pairs executable outside the pilot envelope. Internal-ledger
// execution siblings are listed even where a handler-level hard disable
// also exists, so the flag state is observable and defence is layered.

const TRADING_ROUTES = [
  /^\/orders$/,
  /^\/orders\/(oco|trailing-stop|twap|iceberg)$/,
  // retry-prepare can create a new settlement plan: trading-gated.
  // retry-sync only reconciles an already-broadcast tx against on-chain
  // proof (M04): it must stay reachable under the kill switch.
  /^\/orders\/[^/]+\/retry-prepare$/,
  /^\/trade\/exchange$/,
  /^\/trade\/exchange\/advanced$/,
  /^\/swap$/,
  /^\/universal-liquidity\/execute$/,
  // Hard-disabled product mutations (P2P/futures/staking/LP): classified so
  // kill/trading gate blocks before handler; handler hard-disable remains
  // even when pilot trading is allowed. Cancels/exits stay reachable.
  /^\/p2p\/intents(\/[^/]+\/fill)?$/,
  /^\/futures\/(positions|margin\/deposit)$/,
  /^\/staking\/(stake|unstake\/[^/]+)$/,
  /^\/liquidity$/,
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
const PROVIDER_SWAP_EXECUTION_ROUTES = [
  /^\/swap\/execute$/,
  /^\/buy\/execute$/,
  /^\/provider-swap\/exchange$/,
  /^\/external-swap\/execute$/,
];
const WITHDRAWAL_STATUS_ROUTES = [
  /^\/withdrawals\/[^/]+$/,
  /^\/admin\/withdrawals\/[^/]+\/status$/,
];

export function normalizeSpotPath(path) {
  let p = String(path ?? "/").toLowerCase();
  // Decode only encoded separators/dot segments for gate classification.
  // Express may route some spellings differently, but the gate must never
  // be narrower than the router for a money-mutation path.
  p = p.replace(/%2f/g, "/").replace(/%5c/g, "/").replace(/\\/g, "/");
  p = p.replace(/\/{2,}/g, "/");
  const segments = [];
  for (const segment of p.split("/")) {
    if (!segment || segment === "." || segment === "%2e") continue;
    if (segment === ".." || segment === "%2e%2e" || segment === ".%2e" || segment === "%2e.") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/**
 * Public provider execution is env-gated (exact PROVIDER_SWAP_EXECUTION_ENABLED=true
 * plus explicit kill release). The validated core
 * (providerSwapExecution.mjs) plus durable intent journal and single-venue
 * adapters (providerSwapJournal.mjs, additive provider_swap_intents
 * migration) are implemented and mock-tested, but live creation stays
 * closed until the migration is published with schema review, provider
 * keys are verified present in production secrets (names only), a
 * re-audit passes and a tiny live provider swap is proven — a follow-up
 * change flips this decision. Latent sibling handlers are permanently
 * disabled in middleware + handlers and can never revive on the flip.
 * The kill switch is reported distinctly and
 * also halts provider swap creation: closed in every flag state.
 */
export const PROVIDER_SWAP_EXECUTION_ENV = "PROVIDER_SWAP_EXECUTION_ENABLED";
/**
 * H2: env readiness alone never authorises execution. `schemaEvidence`
 * must be a fresh providerSwapJournalSchemaDiagnostic() result proving
 * the full journal schema — migration 0013 settlement columns included
 * (schemaReady AND settlementSchemaReady). Absent, stale-shaped, or
 * negative evidence fails closed; callers fetch it from the live DB
 * (providerSwapExecutionDecisionWithSchema in providerSwapJournalDb.ts).
 */
export function providerSwapExecutionDecision(env = {}, schemaEvidence = null) {
  if (spotKillSwitchActive(env)) {
    return { allowed: false, code: "SPOT_KILL_SWITCH_ACTIVE",
      error: "The spot trading kill switch is active. Provider swap creation is halted.",
      orderCreated: false, retrySafe: true };
  }
  // Default OFF: only exact "true" enables, and only the journal-wired
  // SimpleSwap journal route (middleware permanently disables latent siblings;
  // LetsExchange closed 2026-10-01, its legacy path returns 410 in handler).
  if (env?.[PROVIDER_SWAP_EXECUTION_ENV] !== "true") {
    return { allowed: false, code: "PROVIDER_SWAP_EXECUTION_DISABLED",
      error: "Provider swap execution is disabled.",
      orderCreated: false, retrySafe: true };
  }
  // PS-ENV-01: mandatory environment pin. Venue hosts are production
  // hosts; a development/test process must never reach them, however
  // the execution flag is set. Exact "production" only.
  if (env?.NODE_ENV !== "production") {
    return { allowed: false, code: "PROVIDER_SWAP_ENVIRONMENT_MISMATCH",
      error: "Provider swap execution requires the production environment.",
      orderCreated: false, retrySafe: true };
  }
  // PS-ENV-03: preflight is enforced authorisation, not diagnostics.
  // Any blocker (allowlists, caps, build identity, venue key names for
  // allowlisted routes) keeps execution closed. Names only, no values.
  const preflight = providerSwapPreflight(env ?? {});
  if (!preflight.envReadyToEnable) {
    return { allowed: false, code: "PROVIDER_SWAP_PREFLIGHT_BLOCKED",
      error: "Provider swap preflight is incomplete; execution stays disabled.",
      blockers: preflight.blockers,
      orderCreated: false, retrySafe: true };
  }
  // H2: schema is part of authorisation, not diagnostics. Without
  // positive evidence that the journal (incl. 0013 payout/refund/
  // settlement columns at exact types) exists in the live DB, a flipped
  // env would create exchanges whose settlement evidence cannot persist.
  if (schemaEvidence?.schemaReady !== true ||
      schemaEvidence?.settlementSchemaReady !== true) {
    const schemaBlockers = [
      ...(Array.isArray(schemaEvidence?.missingColumns)
        ? schemaEvidence.missingColumns.map((c) => `missing_column:${c}`) : []),
      ...(Array.isArray(schemaEvidence?.typeMismatches)
        ? schemaEvidence.typeMismatches.map((m) => `type_mismatch:${m}`) : []),
    ];
    if (!schemaBlockers.length) schemaBlockers.push("schema_evidence_unavailable");
    return { allowed: false, code: "PROVIDER_SWAP_SCHEMA_UNVERIFIED",
      error: "Provider swap journal schema (incl. migration 0013 settlement columns) is not verified; execution stays disabled.",
      blockers: schemaBlockers,
      orderCreated: false, retrySafe: true };
  }
  return { allowed: true, code: null, error: null, orderCreated: false, retrySafe: false };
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
    if (PROVIDER_SWAP_EXECUTION_ROUTES.some((re) => re.test(p))) return "providerSwapExecution";
    // Recovery discovery mutates quarantine/order rows, so the kill switch
    // must stop it before proof, RPC or DB work. Direct cancel/refund and
    // read paths remain reachable as exits.
    if (p === "/orders/recover-evm") return "trading";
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
export function spotReadinessGate(envProvider = () => process.env, options = {}) {
  return async (req, res, next) => {
    const capability = classifySpotRoute(req.method, req.path, req.body);
    if (!capability) return next();
    if (capability === "providerSwapExecution") {
      // F1/F2: env reaches decision; only journal route may ever proceed.
      // Latent pre-journal handlers are permanently disabled, flip or not.
      // H2: when env alone would pass, live journal-schema evidence is
      // required; `providerSwapSchemaDecision` fetches it (DB) and
      // re-decides. No provider wired = schema unverified = closed.
      // The DB is only consulted in that state, never while pinned off.
      let decision = providerSwapExecutionDecision(envProvider());
      if (!decision.allowed &&
          decision.code === "PROVIDER_SWAP_SCHEMA_UNVERIFIED" &&
          typeof options?.providerSwapSchemaDecision === "function") {
        try {
          decision = await options.providerSwapSchemaDecision();
        } catch {
          decision = { allowed: false, code: "PROVIDER_SWAP_SCHEMA_UNVERIFIED",
            error: "Provider swap journal schema could not be verified; execution stays disabled.",
            orderCreated: false, retrySafe: true };
        }
      }
      if (!decision?.allowed) {
        return res.status(503).json({ code: decision?.code ?? "PROVIDER_SWAP_SCHEMA_UNVERIFIED",
          error: decision?.error ?? "Provider swap execution is disabled.",
          orderCreated: false, retrySafe: true });
      }
      if (normalizeSpotPath(req.path) !== "/provider-swap/exchange") {
        return res.status(503).json({ code: "PROVIDER_SWAP_ROUTE_DISABLED",
          error: "This provider execution route is permanently disabled; use the journal-wired exchange route.",
          orderCreated: false, retrySafe: true });
      }
      return next();
    }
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

// A8/ETH is offered as a provider reference market, but its registered
// Ethereum assets can also use the verified wallet-escrow order book.
// This single explicit allowlist is shared by market eligibility and the
// priced-pair check so the two gates cannot drift. Provider catalogs are
// never wholesale converted into order-book markets.
export const WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST = new Set(["A8/ETH"]);
const WALLET_ESCROW_BRIDGE_MARKET_TYPES = new Set(["simpleswap", "letsexchange"]);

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

export function evaluatePricedPair(market, symbol, options = {}) {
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
  // Only native spot markets are server-priced orderbook pairs by default.
  // Provider listings (simpleswap/letsexchange), futures and catalog rows
  // carry reference prices that must never back a spot order. The sole
  // exception is an explicitly allowlisted wallet-escrow bridge pair, and
  // only when an escrow-context caller opts in after its own admission /
  // active-pair checks. The opt-in defaults off.
  const walletEscrowBridgePair =
    options?.allowWalletEscrowBridgePair === true &&
    WALLET_ESCROW_BRIDGE_PAIR_ALLOWLIST.has(normalized) &&
    WALLET_ESCROW_BRIDGE_MARKET_TYPES.has(String(market.type ?? ""));
  if (market.type !== "spot" && !walletEscrowBridgePair) {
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
// the rollout.
//
//   SPOT_MAX_ORDER_NOTIONAL            per-order cap (ETH quote units)
//   SPOT_PER_PAIR_MAX_ORDER_NOTIONAL   "A8/ETH=0.005"
//   SPOT_PER_USER_MAX_ORDER_NOTIONAL   "0xabc…=0.005" (case-insensitive)
//   SPOT_TRADING_PAIR_ALLOWLIST        subset of {A8/ETH}
//   SPOT_TRADING_USER_ALLOWLIST        1–2 distinct EVM wallets
//   SPOT_MAX_WALLET_AGGREGATE_NOTIONAL cumulative per-wallet cap
//   SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL cumulative system cap
//
// R30 T1 code-pinned pilot envelope: the maximum envelope lives in code
// (SPOT_PILOT_ENVELOPE below), not in env. Env/config may only narrow
// (lower caps, fewer wallets) or disable; any env value attempting to
// widen — another pair, a cap above the ceiling, "0"/unlimited, a third
// or non-EVM wallet, an override for a non-pilot pair/wallet, missing
// aggregate caps — fails closed with SPOT_PILOT_ENVELOPE_EXCEEDED at
// readiness, admission, matcher and settlement alike. It is never
// silently clamped-and-traded. Widening requires a reviewed code change
// to the envelope itself, not an env flip.
//
// Malformed limit config also fails closed: a typo must never silently
// widen or drop a cap during a limited rollout.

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
  // R10 aggregate exposure caps: cumulative executed notional per wallet
  // and system-wide. Unset = not configured (pilot refuses); "0" is never
  // unlimited here — an aggregate cap of zero would be a silent no-trade
  // or, misread, an unlimited pilot, so it fails closed as malformed.
  const parseAggregate = (name) => {
    const text = env[name];
    if (text == null || String(text).trim() === "") return { raw: null };
    const raw = parseCapValue(String(text).trim());
    if (raw === null || raw === 0n) return { error: `${name} must be an explicit finite nonzero decimal.` };
    return { raw };
  };
  const walletAggregate = parseAggregate("SPOT_MAX_WALLET_AGGREGATE_NOTIONAL");
  if (walletAggregate.error) return { error: walletAggregate.error };
  const systemAggregate = parseAggregate("SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL");
  if (systemAggregate.error) return { error: systemAggregate.error };
  return {
    error: null,
    maxOrderNotionalRaw,
    maxOrderNotional: maxOrderNotionalRaw === 0n ? "unlimited" : formatRawDecimal(maxOrderNotionalRaw),
    perPair: perPair.map,
    perUser: perUser.map,
    pairAllowlist: pairAllowlist.list,
    userAllowlist: userAllowlist.list,
    maxWalletAggregateNotionalRaw: walletAggregate.raw,
    maxWalletAggregateNotional: walletAggregate.raw === null ? null : formatRawDecimal(walletAggregate.raw),
    maxSystemAggregateNotionalRaw: systemAggregate.raw,
    maxSystemAggregateNotional: systemAggregate.raw === null ? null : formatRawDecimal(systemAggregate.raw),
  };
}

function countDistinctEvmPilotWallets(wallets = []) {
  const evmWallets = wallets
    .map((wallet) => String(wallet ?? "").trim().toLowerCase())
    .filter((wallet) => /^0x[0-9a-f]{40}$/.test(wallet));
  return new Set(evmWallets).size;
}

// ── R30 T1 code-pinned pilot envelope ───────────────────────────────────────
// Hard ceilings. Env may only narrow or disable; see the limits comment
// above. Caps are ETH quote units for the single A8/ETH pilot pair.
export const SPOT_PILOT_ENVELOPE = Object.freeze({
  pair: "A8/ETH",
  maxOrderNotional: "0.01",
  maxWalletAggregateNotional: "0.05",
  maxSystemAggregateNotional: "0.05",
  maxTraderWallets: 2,
});
const PILOT_MAX_ORDER_RAW = 10n ** 16n; // 0.01 × 10^18
const PILOT_MAX_AGGREGATE_RAW = 5n * 10n ** 16n; // 0.05 × 10^18
const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;

function envelopeExceeded(reason) {
  return {
    code: "SPOT_PILOT_ENVELOPE_EXCEEDED",
    error: `Spot pilot configuration exceeds the code-pinned pilot envelope (A8/ETH only, per-order cap at most 0.01, aggregate caps at most 0.05, at most 2 trader wallets): ${reason}. Env may only narrow or disable the pilot; widening requires a reviewed code change.`,
  };
}

/**
 * Classify parsed limit config against the code-pinned envelope.
 * Returns null when the config is inside the envelope, else
 * { code, error }. Shared by readiness, admission, matcher and
 * settlement so every layer classifies the same config identically.
 * `config` must come from parseSpotLimitConfig with no error.
 */
export function spotPilotEnvelopeViolation(config) {
  if (!config || config.error) {
    return envelopeExceeded("limit configuration is missing or invalid");
  }
  if (!config.pairAllowlist?.length) {
    return envelopeExceeded("pair allowlist is empty (empty never means all pairs)");
  }
  for (const pair of config.pairAllowlist) {
    if (pair !== SPOT_PILOT_ENVELOPE.pair) {
      return envelopeExceeded(`pair ${pair} is outside the pilot pair`);
    }
  }
  if (!config.userAllowlist?.length) {
    return envelopeExceeded("trader allowlist is empty (empty never means all wallets)");
  }
  if (config.userAllowlist.length > SPOT_PILOT_ENVELOPE.maxTraderWallets) {
    return envelopeExceeded("more than 2 trader wallets are allowlisted");
  }
  for (const wallet of config.userAllowlist) {
    if (!EVM_ADDRESS_RE.test(wallet)) {
      return envelopeExceeded("trader allowlist contains a non-EVM wallet");
    }
  }
  // Per-order cap: explicit, finite, nonzero, at or under the ceiling.
  // Unset parses to the generic default (1000) and "0" parses to
  // unlimited — both are widen attempts against the envelope.
  if (!config.maxOrderNotionalRaw || config.maxOrderNotionalRaw > PILOT_MAX_ORDER_RAW) {
    return envelopeExceeded("per-order cap is unset, unlimited, or above 0.01");
  }
  for (const [pair, capRaw] of Object.entries(config.perPair ?? {})) {
    if (pair !== SPOT_PILOT_ENVELOPE.pair) {
      return envelopeExceeded(`per-pair cap override for non-pilot pair ${pair}`);
    }
    if (!capRaw || capRaw > PILOT_MAX_ORDER_RAW) {
      return envelopeExceeded("per-pair cap override is unlimited or above 0.01");
    }
  }
  for (const [wallet, capRaw] of Object.entries(config.perUser ?? {})) {
    if (!config.userAllowlist.includes(wallet)) {
      return envelopeExceeded("per-user cap override names a wallet outside the trader allowlist");
    }
    if (!capRaw || capRaw > PILOT_MAX_ORDER_RAW) {
      return envelopeExceeded("per-user cap override is unlimited or above 0.01");
    }
  }
  // Aggregate caps are mandatory pilot evidence, at or under 0.05.
  if (!config.maxWalletAggregateNotionalRaw ||
      config.maxWalletAggregateNotionalRaw > PILOT_MAX_AGGREGATE_RAW) {
    return envelopeExceeded("per-wallet aggregate cap is missing or above 0.05");
  }
  if (!config.maxSystemAggregateNotionalRaw ||
      config.maxSystemAggregateNotionalRaw > PILOT_MAX_AGGREGATE_RAW) {
    return envelopeExceeded("system aggregate cap is missing or above 0.05");
  }
  return null;
}

/**
 * R30 T1 relayer ≠ trader. `options.relayerAddresses` must carry the
 * derived public relayer address(es) — active plus staged rotation
 * (_NEXT) when configured — from the signing module; keys never pass
 * through here. Unknown, empty or malformed relayer identity fails
 * closed: disjointness that cannot be proven is not disjoint. A
 * relayer that is also an allowlisted trader (or a party to this
 * order/fill) fails closed at every layer.
 */
function relayerViolation(config, options, partyWallets = []) {
  const raw = options?.relayerAddresses;
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      code: "SPOT_PILOT_RELAYER_UNKNOWN",
      error: "The settlement relayer identity is unknown, so relayer/trader separation cannot be proven; the pilot is not placeable.",
    };
  }
  const relayers = new Set();
  for (const entry of raw) {
    const address = String(entry ?? "").trim().toLowerCase();
    if (!EVM_ADDRESS_RE.test(address)) {
      return {
        code: "SPOT_PILOT_RELAYER_UNKNOWN",
        error: "The settlement relayer identity is malformed, so relayer/trader separation cannot be proven; the pilot is not placeable.",
      };
    }
    relayers.add(address);
  }
  const traders = new Set([
    ...(config?.userAllowlist ?? []),
    ...partyWallets.map((wallet) => String(wallet ?? "").trim().toLowerCase()),
  ]);
  for (const relayer of relayers) {
    if (traders.has(relayer)) {
      return {
        code: "SPOT_PILOT_RELAYER_IS_TRADER",
        error: "The settlement relayer is also a pilot trader wallet; relayer and trader wallets must be disjoint. Rotate to an independent relayer wallet before trading.",
      };
    }
  }
  return null;
}

/** Tightest finite cap for one (pair, user); null = explicitly unlimited. */
function effectiveCapRawFor(config, normalized, user) {
  const caps = [config.maxOrderNotionalRaw];
  if (Object.hasOwn(config.perPair, normalized)) caps.push(config.perPair[normalized]);
  if (Object.hasOwn(config.perUser, user)) caps.push(config.perUser[user]);
  const finiteCaps = caps.filter((c) => c > 0n);
  return finiteCaps.length ? finiteCaps.reduce((a, b) => (a < b ? a : b)) : null;
}

/**
 * Evaluate rollout allowlists + notional caps for one order.
 * `price` must be the server-side effective price (signed limit/stop
 * price, or the server market price for market orders) — never a
 * client-supplied valuation. Quantity/price are decimal strings.
 */
export function evaluateOrderLimits({ symbol, walletAddress, quantity, price } = {}, env = {}, options = {}) {
  const config = parseSpotLimitConfig(env);
  if (config.error) {
    return { allowed: false, code: "SPOT_LIMIT_CONFIG_INVALID", error: `Spot limit configuration is invalid: ${config.error}` };
  }
  // R30 T1: admission classifies the envelope and relayer separation
  // exactly as readiness and settlement do. A widened env or a
  // relayer-as-trader is refused here even if a caller skipped the
  // pilot decision.
  const envelope = spotPilotEnvelopeViolation(config);
  if (envelope) return { allowed: false, ...envelope };
  const relayer = relayerViolation(config, options, [walletAddress]);
  if (relayer) return { allowed: false, ...relayer };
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
  const effectiveCapRaw = effectiveCapRawFor(config, normalized, user);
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

// ── Execution-time notional cap (re-audit 15 A4) ────────────────────────────
// The entry cap values an order at its limit price (or the last price for
// market orders). That is NOT an execution bound for sells or market
// orders: a sell limit priced at 1 can fill against a resting buy at
// 60,000, and a market order fills at whatever the book holds, not at
// lastPrice. The cap must therefore be re-applied at fill time, on the
// ACTUAL fill price, cumulatively per order (prior executed notional +
// this fill), for BOTH parties. This planner returns the largest fill
// quantity that keeps every party within their effective cap; the
// matcher truncates to it (or skips the match when it is zero).
// Fail-closed: malformed config, price, quantity, prior-notional, an
// unlisted pair/user, or a missing party all yield maxFillQuantity "0".

export function planExecutionCappedFill(
  { symbol, parties, fillQuantity, fillPrice, systemAggregatePriorNotional } = {},
  env = {},
  options = {},
) {
  const refuse = (code, error) => ({
    allowed: false,
    code,
    error,
    maxFillQuantity: "0",
    capped: true,
    limit: null,
    headroomNotional: "0",
  });
  const config = parseSpotLimitConfig(env);
  if (config.error) {
    return refuse(
      "SPOT_LIMIT_CONFIG_INVALID",
      `Spot limit configuration is invalid: ${config.error}`,
    );
  }
  // R30 T1: matcher/settlement classify the envelope and relayer
  // separation exactly as readiness and admission do.
  const envelope = spotPilotEnvelopeViolation(config);
  if (envelope) return refuse(envelope.code, envelope.error);
  const relayer = relayerViolation(
    config,
    options,
    Array.isArray(parties) ? parties.map((party) => party?.walletAddress) : [],
  );
  if (relayer) return refuse(relayer.code, relayer.error);
  const normalized = normalizePairSymbol(symbol);
  if (!normalized) return refuse("PAIR_NOT_PRICED", "Invalid pair symbol.");
  if (config.pairAllowlist.length && !config.pairAllowlist.includes(normalized)) {
    return refuse("PAIR_NOT_IN_ROLLOUT", `Pair ${normalized} is not in the current spot rollout.`);
  }
  const fillQuantityRaw = parseDecimalToRaw(fillQuantity);
  const fillPriceRaw = parseDecimalToRaw(fillPrice);
  if (
    fillQuantityRaw === null || fillQuantityRaw <= 0n ||
    fillPriceRaw === null || fillPriceRaw <= 0n
  ) {
    return refuse(
      "SPOT_ORDER_NOTIONAL_INVALID",
      "Fill quantity and fill price must be positive decimals.",
    );
  }
  if (!Array.isArray(parties) || parties.length === 0) {
    return refuse("SPOT_USER_REQUIRED", "At least one order party is required.");
  }
  let maxFillQuantityRaw = fillQuantityRaw;
  let tightestLimitRaw = null;
  let tightestHeadroomRaw = null;
  // R10: when aggregate caps are configured, aggregate priors are
  // mandatory evidence — missing/malformed prior state fails closed
  // rather than assuming zero cumulative exposure.
  const aggregateHeadrooms = [];
  if (config.maxSystemAggregateNotionalRaw !== null) {
    const priorRaw = parseDecimalToRaw(systemAggregatePriorNotional);
    if (priorRaw === null) {
      return refuse("SPOT_AGGREGATE_PRIOR_UNKNOWN", "System aggregate executed notional is unknown; refusing fill.");
    }
    aggregateHeadrooms.push(config.maxSystemAggregateNotionalRaw > priorRaw
      ? config.maxSystemAggregateNotionalRaw - priorRaw : 0n);
  }
  for (const party of parties) {
    const user = String(party?.walletAddress ?? "").trim().toLowerCase();
    if (!user) return refuse("SPOT_USER_REQUIRED", "A wallet address is required for every party.");
    if (config.userAllowlist.length && !config.userAllowlist.includes(user)) {
      return refuse("USER_NOT_IN_ROLLOUT", "A party to this fill is not in the current spot rollout.");
    }
    // Prior executed notional must be exact and known; unknown or
    // malformed prior state fails closed rather than assuming zero.
    const priorRaw = parseDecimalToRaw(party?.priorExecutedNotional ?? "0");
    if (priorRaw === null) {
      return refuse(
        "SPOT_ORDER_NOTIONAL_INVALID",
        "Prior executed notional for a party is not a valid decimal.",
      );
    }
    if (config.maxWalletAggregateNotionalRaw !== null) {
      const aggregatePriorRaw = parseDecimalToRaw(party?.aggregatePriorNotional);
      if (aggregatePriorRaw === null) {
        return refuse("SPOT_AGGREGATE_PRIOR_UNKNOWN", "Wallet aggregate executed notional is unknown; refusing fill.");
      }
      aggregateHeadrooms.push(config.maxWalletAggregateNotionalRaw > aggregatePriorRaw
        ? config.maxWalletAggregateNotionalRaw - aggregatePriorRaw : 0n);
    }
    const capRaw = effectiveCapRawFor(config, normalized, user);
    if (capRaw === null) continue; // explicitly unlimited for this party
    if (tightestLimitRaw === null || capRaw < tightestLimitRaw) tightestLimitRaw = capRaw;
    const headroomRaw = capRaw > priorRaw ? capRaw - priorRaw : 0n;
    if (tightestHeadroomRaw === null || headroomRaw < tightestHeadroomRaw) {
      tightestHeadroomRaw = headroomRaw;
    }
    // Largest quantity whose fill value (rounded UP, as settlement
    // does) still fits the remaining headroom.
    const partyMaxRaw = (headroomRaw * 10n ** 18n) / fillPriceRaw;
    if (partyMaxRaw < maxFillQuantityRaw) maxFillQuantityRaw = partyMaxRaw;
  }
  for (const headroomRaw of aggregateHeadrooms) {
    if (tightestHeadroomRaw === null || headroomRaw < tightestHeadroomRaw) {
      tightestHeadroomRaw = headroomRaw;
    }
    const aggregateMaxRaw = (headroomRaw * 10n ** 18n) / fillPriceRaw;
    if (aggregateMaxRaw < maxFillQuantityRaw) maxFillQuantityRaw = aggregateMaxRaw;
  }
  return {
    allowed: maxFillQuantityRaw > 0n,
    code: maxFillQuantityRaw > 0n ? null : "SPOT_ORDER_LIMIT_EXCEEDED",
    error: maxFillQuantityRaw > 0n
      ? null
      : "Executed notional for this order has reached the current spot limit.",
    maxFillQuantity: formatRawDecimal(maxFillQuantityRaw),
    capped: maxFillQuantityRaw < fillQuantityRaw,
    limit: tightestLimitRaw === null ? "unlimited" : formatRawDecimal(tightestLimitRaw),
    headroomNotional: tightestHeadroomRaw === null
      ? "unlimited"
      : formatRawDecimal(tightestHeadroomRaw),
  };
}

/**
 * Strict, finite, explicitly approved wallet-to-wallet pilot envelope.
 * R30 T1: the envelope maximum is code-pinned (spotPilotEnvelopeViolation)
 * and the relayer must be proven disjoint from the trader allowlist via
 * `options.relayerAddresses` (derived public addresses). A pilot that
 * would otherwise be allowed but whose relayer is unknown or is itself
 * a trader fails closed — readiness must never read placeable then.
 */
export function spotPilotDecision(env = {}, options = {}) {
  const gate = spotGateDecision("trading", env);
  if (!gate.allowed) return gate;
  if (env.TRADING_KILL_SWITCH !== "false" || env.EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED !== "true") {
    return { allowed: false, code: "SPOT_PILOT_NOT_APPROVED", error: "Explicit mainnet approval and an explicit off kill switch are required." };
  }
  if (env.DEPOSIT_CREDITING_ENABLED === "true" || env.WITHDRAWALS_ENABLED === "true") {
    return { allowed: false, code: "SPOT_PILOT_LEDGER_ENABLED", error: "Ledger deposits and withdrawals must remain disabled for this wallet-only pilot." };
  }
  const config = parseSpotLimitConfig(env);
  if (config.error) {
    return { allowed: false, code: "SPOT_PILOT_LIMITS_REQUIRED", error: "Explicit finite nonzero per-order, per-wallet aggregate and system aggregate notional caps and nonempty wallet/pair allowlists are required." };
  }
  // Missing/empty/unlimited limits are envelope violations, classified
  // identically here, at admission and in the matcher (R30 T1).
  const envelope = spotPilotEnvelopeViolation(config);
  if (envelope) return { allowed: false, ...envelope };
  const relayer = relayerViolation(config, options);
  if (relayer) return { allowed: false, ...relayer };
  const counterpartyWarning = countDistinctEvmPilotWallets(config.userAllowlist) < 2
    ? {
        code: "SPOT_PILOT_COUNTERPARTIES_REQUIRED",
        error: "Only one distinct Ethereum pilot wallet is allowlisted; the escrow contract rejects self-matches, so fills cannot settle.",
      }
    : null;
  return { allowed: true, code: null, error: null, counterpartyWarning };
}

/**
 * Pilot/pair/wallet eligibility for readiness presentation. This does not
 * evaluate order size: readiness has no trustworthy quantity/server-price
 * pair, so preflight and order entry remain authoritative for caps.
 */
export function pilotReadinessEligibility({ symbol, walletAddress } = {}, env = {}, options = {}) {
  const pilot = spotPilotDecision(env, options);
  const suppliedWallet = String(walletAddress ?? "").trim().toLowerCase();
  if (!pilot.allowed) {
    return {
      pilotAllowed: false,
      pairAllowed: false,
      walletAllowed: suppliedWallet ? false : null,
      code: pilot.code,
      error: pilot.error,
    };
  }
  const config = parseSpotLimitConfig(env);
  if (config.error) {
    return {
      pilotAllowed: false,
      pairAllowed: false,
      walletAllowed: suppliedWallet ? false : null,
      code: "SPOT_LIMIT_CONFIG_INVALID",
      error: `Spot limit configuration is invalid: ${config.error}`,
    };
  }
  const counterpartyWarning = countDistinctEvmPilotWallets(config.userAllowlist) < 2
    ? {
        code: "SPOT_PILOT_COUNTERPARTIES_REQUIRED",
        error: "Only one distinct Ethereum pilot wallet is allowlisted; the escrow contract rejects self-matches, so fills cannot settle.",
      }
    : null;
  const normalized = normalizePairSymbol(symbol);
  const pairAllowed = Boolean(normalized && config.pairAllowlist.includes(normalized));
  const walletAllowed = suppliedWallet
    ? config.userAllowlist.includes(suppliedWallet)
    : null;
  if (!pairAllowed) {
    return {
      pilotAllowed: true,
      pairAllowed: false,
      walletAllowed,
      code: "PAIR_NOT_IN_ROLLOUT",
      counterpartyWarning,
      error: normalized
        ? `Pair ${normalized} is not in the current spot rollout.`
        : "Invalid pair symbol.",
    };
  }
  if (walletAllowed === null) {
    return {
      pilotAllowed: true,
      pairAllowed: true,
      walletAllowed: null,
      code: "PILOT_WALLET_REQUIRED",
      counterpartyWarning,
      error: "Connect the allowlisted pilot wallet on Ethereum mainnet.",
    };
  }
  if (!walletAllowed) {
    return {
      pilotAllowed: true,
      pairAllowed: true,
      walletAllowed: false,
      code: "USER_NOT_IN_ROLLOUT",
      counterpartyWarning,
      error: "This wallet is not in the current spot rollout.",
    };
  }
  return {
    pilotAllowed: true,
    pairAllowed: true,
    walletAllowed: true,
    code: null,
    error: null,
    counterpartyWarning,
  };
}

/**
 * Escrow-only pilot admission for one order. These are order parameters,
 * not credentials: admission additionally requires the signed order and
 * on-chain escrow lock verification in the route, so supplying conforming
 * parameters cannot bypass authentication or funding proof.
 */
export function escrowPilotAdmission({ walletSourceClaim, isEvmAddress, orderType, chainId, hasLockTxHash } = {}) {
  const allowed =
    walletSourceClaim !== "orah" &&
    isEvmAddress === true &&
    orderType === "limit" &&
    Number(chainId) === 1 &&
    hasLockTxHash === true;
  return allowed
    ? { allowed: true, code: null, error: null }
    : { allowed: false, code: "SPOT_ESCROW_ONLY", error: "Only signed Ethereum mainnet escrow-backed limit orders are available in this pilot." };
}
