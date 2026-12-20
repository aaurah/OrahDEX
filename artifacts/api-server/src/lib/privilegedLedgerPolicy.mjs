/**
 * privilegedLedgerPolicy.mjs — dedicated policy for privileged ledger
 * mutations (re-audit 15 Group A2).
 *
 * Routes that mint/burn or manually adjust internal ledger balances
 * (exchange mint/burn, admin mint-burn, admin ledger-adjust, admin
 * balance-adjust, ledger wipe, seeded-pool reclaim) create or destroy
 * user-visible money without a deposit/withdrawal proof. The same
 * policy gates direct treasury movements that bypass the ledger
 * entirely (BSV settlement-wallet send, EVM hot-wallet rescue,
 * bulk withdrawal retry, bot-profit withdraw): an admin session alone
 * must never broadcast platform funds. Admin-session
 * auth alone is not enough: a stolen owner session or a fat-fingered
 * UI call must not silently move ledger money while trading is halted.
 *
 * Policy (ALL must hold, checked in the handler after admin auth —
 * this never widens who can reach a route):
 *   1. PRIVILEGED_LEDGER_MUTATIONS_ENABLED is exactly "true"
 *      (default off; any other value, including ambiguous spellings,
 *      means off — the emergency path is separately authorised by
 *      the operator flipping this on for the incident, then off).
 *   2. The trading kill switch is not active. Ambiguous kill-switch
 *      values count as active (spotKillSwitchActive, A6), so a halt
 *      cannot be bypassed by minting balances around it.
 *   3. The request carries an explicit per-request emergency
 *      authorisation: confirmPrivilegedLedgerMutation ===
 *      "PRIVILEGED_LEDGER_MUTATION" and a human reason (body.reason
 *      or body.note, at least 10 non-space characters). The reason
 *      and the admin principal are written to the audit log in the
 *      SAME transaction as the balance change (see
 *      insertPrivilegedLedgerAudit), so a mutation can never commit
 *      unaudited.
 */

import { spotKillSwitchActive } from "./spotTradingFlags.mjs";

export const PRIVILEGED_LEDGER_MUTATIONS_ENV = "PRIVILEGED_LEDGER_MUTATIONS_ENABLED";
export const PRIVILEGED_LEDGER_CONFIRMATION = "PRIVILEGED_LEDGER_MUTATION";
export const PRIVILEGED_LEDGER_MIN_REASON_LENGTH = 10;

/** Exact privileged financial-mutation routes (method + normalized path). */
const PRIVILEGED_LEDGER_ROUTES = new Set([
  "POST /trade/exchange/mint",
  "POST /trade/exchange/burn",
  "POST /admin/mint-burn",
  "POST /admin/ledger-adjust",
  "POST /admin/balance-adjust",
  "DELETE /admin/ledger-wipe-all",
  "POST /admin/seeded-pool/reclaim",
  "POST /admin/bsv-wallet/send",
  "POST /admin/rescue-evm-wallet",
  "POST /admin/retry-pending-withdrawals",
  "POST /admin/bot-profit/withdraw",
]);

export function isPrivilegedLedgerRoute(method, path) {
  const m = String(method ?? "").toUpperCase();
  let p = String(path ?? "/").toLowerCase().replace(/\/{2,}/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  // Routers mount under /api and sometimes /api/admin; accept the
  // spellings that actually reach these handlers, nothing broader.
  const candidates = [p, p.replace(/^\/api(?=\/)/, "")];
  if (candidates.some((candidate) => PRIVILEGED_LEDGER_ROUTES.has(`${m} ${candidate}`))) return true;
  // Single-withdrawal retry carries the request id in the path.
  return m === "POST" && candidates.some((candidate) =>
    /^\/admin\/withdrawals\/[^/]+\/retry$/.test(candidate));
}

/**
 * Decide whether one privileged ledger mutation may proceed.
 * `body` is the parsed request body; `principal` is the authenticated
 * admin session principal (never client-supplied).
 * Returns { allowed, code, error, reason, reference }.
 */
export function privilegedLedgerDecision({ body, principal } = {}, env = {}) {
  const refuse = (code, error) => ({ allowed: false, code, error, reason: null, reference: null });
  if (env?.[PRIVILEGED_LEDGER_MUTATIONS_ENV] !== "true") {
    return refuse(
      "PRIVILEGED_LEDGER_MUTATIONS_DISABLED",
      "Privileged ledger mutations are disabled. Set PRIVILEGED_LEDGER_MUTATIONS_ENABLED=true only for a separately authorised emergency, then turn it off.",
    );
  }
  if (spotKillSwitchActive(env)) {
    return refuse(
      "SPOT_KILL_SWITCH_ACTIVE",
      "The trading kill switch is active. Privileged ledger mutations are halted with trading, deposit crediting and withdrawals.",
    );
  }
  if (typeof principal !== "string" || !principal.trim()) {
    return refuse(
      "PRIVILEGED_LEDGER_PRINCIPAL_REQUIRED",
      "An authenticated administrator principal is required for a privileged ledger mutation.",
    );
  }
  if (body?.confirmPrivilegedLedgerMutation !== PRIVILEGED_LEDGER_CONFIRMATION) {
    return refuse(
      "PRIVILEGED_LEDGER_CONFIRMATION_REQUIRED",
      `Send confirmPrivilegedLedgerMutation: "${PRIVILEGED_LEDGER_CONFIRMATION}" to authorise this emergency ledger mutation.`,
    );
  }
  const reasonRaw = typeof body?.reason === "string" ? body.reason : body?.note;
  const reason = typeof reasonRaw === "string" ? reasonRaw.trim() : "";
  if (reason.length < PRIVILEGED_LEDGER_MIN_REASON_LENGTH) {
    return refuse(
      "PRIVILEGED_LEDGER_REASON_REQUIRED",
      `A reason of at least ${PRIVILEGED_LEDGER_MIN_REASON_LENGTH} characters is required and is written to the audit log.`,
    );
  }
  const referenceRaw = body?.reference;
  const reference = typeof referenceRaw === "string" && referenceRaw.trim()
    ? referenceRaw.trim().slice(0, 200)
    : null;
  return { allowed: true, code: null, error: null, reason: reason.slice(0, 500), reference };
}

/** Audit note stored with the mutation: route, reason, reference. */
export function privilegedLedgerAuditNote({ route, reason, reference }) {
  const base = `[${route}] ${reason}`;
  return (reference ? `${base} (ref: ${reference})` : base).slice(0, 1000);
}

/**
 * Express-shaped handler gate. Call AFTER requireAdminToken (admin
 * auth is unchanged and still required); reads the principal from the
 * verified admin session, never from the request body. Returns the
 * allowed decision, or null after sending the refusal response.
 */
export function requirePrivilegedLedgerPolicy(req, res, env = process.env) {
  const decision = privilegedLedgerDecision(
    { body: req?.body ?? {}, principal: req?.adminSession?.principal },
    env,
  );
  if (decision.allowed) return decision;
  const status =
    decision.code === "PRIVILEGED_LEDGER_MUTATIONS_DISABLED" ||
    decision.code === "SPOT_KILL_SWITCH_ACTIVE"
      ? 503
      : 400;
  res.status(status).json({ error: decision.error, code: decision.code });
  return null;
}
