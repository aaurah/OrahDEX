/**
 * unverifiedMoneyPaths.mjs — re-audit 15 finding A1 (High).
 *
 * Creator-coin trades, liquidity adds, options orders/exercise, prediction
 * bets/claims and CopyVault deposit/withdraw/execution/valuation all wrote
 * ledger entries that were ungated by the spot flags, the kill switch and
 * the notional caps, and whose funding is unproven:
 *
 *   - creator trade   prices against VIRTUAL bonding-curve reserves
 *                     (INIT_VIRTUAL_BSV seeded with no backing deposit);
 *                     a sell credits real ledger balance out of that
 *                     virtual reserve.
 *   - liquidity add   debits into an internal pool with no proven
 *                     segregation/backing reconciliation.
 *   - options order   debits collateral in a separate transaction from
 *                     the order insert (non-atomic); exercise credits
 *                     intrinsic profit + collateral with no counterparty
 *                     or reserve funding the profit leg (unbacked,
 *                     non-atomic credit after the status update).
 *   - prediction      claim pays out of `round.totalAmount`, which
 *                     includes randomly seeded fake bull/bear pool
 *                     amounts (seedIfEmpty) — float, not collected stakes.
 *   - CopyVault       withdraw redeems shares at a share_price set by
 *                     sync-price/trade mark-to-market with no proven NAV
 *                     backing; deposit/execution/valuation feed that NAV.
 *
 * These surfaces are therefore HARD-DISABLED IN CODE, not merely
 * flag-gated: no env var (TRADING_ENABLED, kill switch off, caps) can
 * resurrect them. Re-enabling any of them needs its own reviewed change
 * that first proves funding/backing and atomicity. The kill-switch and
 * trading-flag state is still reported in every decision so operators
 * can see the full posture, and the block fires before signature/nonce
 * consumption and before any ledger write at three layers:
 *   1. route-classification middleware mounted ahead of every router,
 *   2. first line of each handler (covers any path spelling that reaches
 *      the handler),
 *   3. service layer (ledger.addLiquidity, copyOrchestrator execution,
 *      options debit/credit helpers, financial-action challenge
 *      issuance) so in-process callers cannot bypass the pause.
 *
 * Preserved exits (authenticated, reconciled, verifiably funded — the
 * only A1-adjacent mutations left reachable, including under the kill
 * switch, matching the spot-flag exit-path policy):
 *   - DELETE /liquidity/:positionId — a position row exists only if the
 *     add debited both assets in the same transaction; removal returns
 *     exactly the stored amounts atomically under a signed challenge.
 *   - POST /options/cancel/:orderId — collateral is debited (committed)
 *     before the order row is inserted, so an open order proves its
 *     collateral was collected; cancel refunds the deterministically
 *     recomputed collateral atomically under a signed proof.
 * Everything else that credits from unproven value (creator sell,
 * options exercise, prediction claim, CopyVault withdraw) stays blocked
 * until operator reconciliation evidences what is actually owed.
 */

import { normalizeSpotPath, spotKillSwitchActive } from "./spotTradingFlags.mjs";

export const UNVERIFIED_MONEY_PATHS = {
  "creator-trade": {
    code: "CREATOR_TRADE_DISABLED",
    error:
      "Creator coin trading is disabled. Bonding-curve reserves are virtual and unfunded, so buys and sells cannot settle against the ledger.",
  },
  "liquidity-add": {
    code: "LIQUIDITY_ADD_DISABLED",
    error:
      "Adding liquidity is disabled. Pool backing is not reconciled; existing positions can still be removed.",
  },
  "options-order": {
    code: "OPTIONS_ORDER_DISABLED",
    error:
      "Options orders are disabled. Collateral handling is non-atomic and exercise payouts are unbacked; open orders can still be cancelled for a collateral refund.",
  },
  "options-exercise": {
    code: "OPTIONS_EXERCISE_DISABLED",
    error:
      "Options exercise is disabled. Exercise profit has no proven counterparty/reserve funding.",
  },
  "prediction-bet": {
    code: "PREDICTION_BET_DISABLED",
    error:
      "Prediction bets are disabled. Round pools include seeded amounts that are not collected stakes.",
  },
  "prediction-claim": {
    code: "PREDICTION_CLAIM_DISABLED",
    error:
      "Prediction claims are disabled. Payouts would draw on seeded pool float, not only collected stakes; stakes need operator reconciliation.",
  },
  "copy-deposit": {
    code: "COPY_VAULT_DEPOSIT_DISABLED",
    error:
      "CopyVault deposits are disabled. Vault NAV/share price backing is unproven.",
  },
  "copy-withdraw": {
    code: "COPY_VAULT_WITHDRAW_DISABLED",
    error:
      "CopyVault withdrawals are disabled. Redemption value depends on an unproven NAV/share price; positions need operator reconciliation.",
  },
  "copy-trade": {
    code: "COPY_VAULT_TRADE_DISABLED",
    error:
      "CopyVault trade execution is disabled. Mirrored execution feeds an unproven NAV.",
  },
  "handcash-pay": {
    code: "HANDCASH_PAY_DISABLED",
    error:
      "HandCash payment execution is disabled during the spot-only pilot. It bypassed the spot kill switch with no idempotency or caps.",
  },
  "copy-sync-price": {
    code: "COPY_VAULT_VALUATION_DISABLED",
    error:
      "CopyVault valuation (sync-price) is disabled. Share price cannot be marked without proven NAV backing.",
  },
};

/** Financial-action challenge actions that must not even mint a nonce. */
export const DISABLED_FINANCIAL_ACTIONS = {
  "options.order": "options-order",
  "options.exercise": "options-exercise",
  "prediction.bet": "prediction-bet",
  "prediction.claim": "prediction-claim",
  "copy.deposit": "copy-deposit",
  "copy.withdraw": "copy-withdraw",
};

/**
 * Decide whether an A1 surface may proceed. Always refuses: these paths
 * are hard-disabled in code and no flag combination re-enables them.
 * Unknown surfaces fail closed too.
 */
export function unverifiedPathDecision(surface, env = {}) {
  const killSwitch = spotKillSwitchActive(env);
  const tradingEnabled = env?.TRADING_ENABLED === "true";
  const entry = Object.entries(UNVERIFIED_MONEY_PATHS).find(([name]) => name === surface);
  const spec = entry
    ? entry[1]
    : {
        code: "UNVERIFIED_PATH_DISABLED",
        error: "This financial path is disabled pending funding verification.",
      };
  return {
    allowed: false,
    surface,
    hardDisabled: true,
    killSwitch,
    tradingEnabled,
    code: spec.code,
    error: spec.error,
  };
}

/** Operator-visible status for readiness/operator-gates surfaces. */
export function unverifiedMoneyPathStatus(env = {}) {
  return {
    hardDisabled: true,
    killSwitch: spotKillSwitchActive(env),
    tradingEnabled: env?.TRADING_ENABLED === "true",
    surfaces: Object.entries(UNVERIFIED_MONEY_PATHS).map(([surface, spec]) => ({
      surface,
      code: spec.code,
      allowed: false,
    })),
    preservedExits: [],
    legacyRefunds: legacyRefundDecision(env),
    note: "Hard-disabled in code (re-audit 15 A1): env flags and caps cannot re-enable; re-enabling needs a reviewed change proving funding/backing. Legacy liquidity removal and options-order cancel additionally require LEGACY_REFUND_RECONCILIATION_EVIDENCED=true (F-04).",
  };
}

// ── Route classification ────────────────────────────────────────────────────
// Exact A1 mutation routes. Reads, admin contract/vault creation (no
// ledger write), and the two preserved exits are deliberately absent.

export const LEGACY_REFUND_RECONCILIATION_ENV =
  "LEGACY_REFUND_RECONCILIATION_EVIDENCED";
/** F-04: legacy options/LP refunds credit from historical rows whose
 * original funding may be seeded/unbacked. Refuse unless operator has
 * evidenced reconciliation with the exact flag value. */
export function legacyRefundDecision(env = {}) {
  const evidenced = env?.[LEGACY_REFUND_RECONCILIATION_ENV] === "true";
  return {
    allowed: evidenced,
    evidenced,
    code: "LEGACY_REFUND_RECONCILIATION_REQUIRED",
    error:
      "Legacy collateral/liquidity refunds are disabled until operator reconciliation evidences verified original funding for historical positions.",
  };
}
export function rejectLegacyRefundIfUnevidenced(res, env = process.env) {
  const decision = legacyRefundDecision(env);
  if (decision.allowed) return false;
  res.status(503).json({ code: decision.code, error: decision.error });
  return true;
}
export function assertLegacyRefundEvidenced(env = process.env) {
  const decision = legacyRefundDecision(env);
  if (!decision.allowed) throw new Error(`${decision.code}: ${decision.error}`);
}

const ROUTE_SURFACES = [
  [/^\/handcash\/pay$/, "handcash-pay"],
  [/^\/social\/trade\/challenge$/, "creator-trade"],
  [/^\/social\/creators\/[^/]+\/trade$/, "creator-trade"],
  [/^\/liquidity$/, "liquidity-add"],
  [/^\/options\/order$/, "options-order"],
  [/^\/options\/exercise\/[^/]+$/, "options-exercise"],
  [/^\/prediction\/bet$/, "prediction-bet"],
  [/^\/prediction\/claim$/, "prediction-claim"],
  [/^\/copy\/vaults\/[^/]+\/deposit$/, "copy-deposit"],
  [/^\/copy\/vaults\/[^/]+\/withdraw$/, "copy-withdraw"],
  [/^\/copy\/vaults\/[^/]+\/trade$/, "copy-trade"],
  [/^\/copy\/vaults\/[^/]+\/sync-price$/, "copy-sync-price"],
];

function normalizePath(path) {
  let p = normalizeSpotPath(path);
  // Resolve dot segments defensively; the handler-level guard is the
  // backstop for any spelling this misses.
  const segments = [];
  for (const segment of p.split("/")) {
    if (segment === "." || segment === "") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  p = `/${segments.join("/")}`;
  return p;
}

/**
 * Map a request to the A1 surface it would mutate, or null when these
 * hard disables do not gate it. The liquidity challenge is body-aware:
 * only the add challenge is blocked; the remove challenge serves the
 * preserved exit and stays reachable.
 */
export function classifyUnverifiedRoute(method, path, body) {
  const m = String(method ?? "").toUpperCase();
  if (m !== "POST") return null;
  const p = normalizePath(path);
  if (p === "/liquidity/challenge") {
    return body?.action === "add" ? "liquidity-add" : null;
  }
  for (const [pattern, surface] of ROUTE_SURFACES) {
    if (pattern.test(p)) return surface;
  }
  return null;
}

/**
 * Express-shaped gate middleware. Mounted ahead of the spot-flag gate
 * and every router so a blocked request never reaches a handler, a
 * signature check that could consume a nonce, or the database.
 */
export function unverifiedMoneyPathGate(envProvider = () => process.env) {
  return (req, res, next) => {
    const p = normalizePath(req.path);
    const isLegacyRefund =
      (req.method === "DELETE" && /^\/liquidity\/[^/]+$/.test(p)) ||
      (req.method === "POST" && /^\/options\/cancel\/[^/]+$/.test(p));
    if (isLegacyRefund && rejectLegacyRefundIfUnevidenced(res, envProvider())) {
      return;
    }
    const surface = classifyUnverifiedRoute(req.method, req.path, req.body);
    if (!surface) return next();
    const decision = unverifiedPathDecision(surface, envProvider());
    return res.status(503).json({ code: decision.code, error: decision.error });
  };
}

/**
 * Handler-level guard: first line of every A1 handler. Sends the 503
 * and returns true when the request must stop (always, while
 * hard-disabled), before auth proof verification consumes a nonce.
 */
export function rejectUnverifiedMoneyPath(res, surface, env = process.env) {
  const decision = unverifiedPathDecision(surface, env);
  res.status(503).json({ code: decision.code, error: decision.error });
  return true;
}

/** Service-layer guard for in-process callers with no HTTP response. */
export function assertUnverifiedMoneyPathDisabled(surface, env = process.env) {
  const decision = unverifiedPathDecision(surface, env);
  throw new Error(`${decision.code}: ${decision.error}`);
}
