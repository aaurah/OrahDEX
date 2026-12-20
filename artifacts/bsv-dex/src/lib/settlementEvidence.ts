/**
 * FE01: a matched order is not, by itself, evidence of on-chain settlement.
 *
 * The order API can return several materially different outcomes that the UI
 * previously collapsed into "settled on-chain":
 *
 * - pending_confirmation: a settlement proof was retained and receipt
 *   reconciliation is still running (HTTP 202). Do not resubmit.
 * - htlc_pending: the fill matched but the HTLC lock/claim lifecycle has not
 *   completed; the txid is a placeholder, not a broadcast.
 * - local_record_only: the fill settled in the OrahDEX ledger and the audit
 *   transaction was NOT broadcast (`local:`-prefixed deterministic id).
 * - broadcast_unconfirmed: a real transaction hash exists, but this response
 *   carries no confirmation/finality proof for it.
 * - confirmed_onchain: the backend verified the settlement receipt and event
 *   at the required confirmation depth (Ethereum order-book escrow).
 * - ledger_recorded: a fill was recorded with no transaction reference.
 * - open: no fill yet.
 * - unknown: the payload does not support any stronger claim.
 *
 * Only `confirmed_onchain` may be described as settled on-chain.
 */

export type SettlementEvidenceState =
  | "open"
  | "pending_confirmation"
  | "htlc_pending"
  | "local_record_only"
  | "broadcast_unconfirmed"
  | "confirmed_onchain"
  | "ledger_recorded"
  | "unknown";

export interface SettlementEvidence {
  state: SettlementEvidenceState;
  /** Real broadcast hash, or null for placeholders/local records. */
  txid: string | null;
  /** Explorer link, only for a real hash the link actually references. */
  explorerUrl: string | null;
  matched: boolean;
}

const EVM_TX_RE = /^0x[0-9a-fA-F]{64}$/;
const BARE_TX_RE = /^[0-9a-fA-F]{64}$/;

export function isRealSettlementTxid(value: unknown): value is string {
  return typeof value === "string" && (EVM_TX_RE.test(value) || BARE_TX_RE.test(value));
}

const KNOWN_STATES = new Set<string>([
  "open", "pending_confirmation", "htlc_pending", "local_record_only",
  "broadcast_unconfirmed", "confirmed_onchain", "ledger_recorded", "unknown",
]);

function explorerUrlFor(txid: string | null, raw: unknown): string | null {
  if (!txid || typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  // The link must reference this transaction, not a contract/placeholder page.
  if (!url.pathname.toLowerCase().includes(txid.toLowerCase())) return null;
  return raw;
}

export function classifyOrderSettlement(data: any): SettlementEvidence {
  const rawTxid = typeof data?.settlementTxid === "string"
    ? data.settlementTxid
    : typeof data?.txid === "string" ? data.txid : null;
  const txid = isRealSettlementTxid(rawTxid) ? rawTxid : null;
  const explorerUrl = explorerUrlFor(txid, data?.explorerUrl);
  const matched = data?.matched === true;
  const done = (state: SettlementEvidenceState): SettlementEvidence =>
    ({ state, txid, explorerUrl, matched });

  const code = typeof data?.code === "string" ? data.code : "";
  const status = typeof data?.status === "string" ? data.status.toLowerCase() : "";
  if (
    data?.settlementPending === true ||
    code === "SETTLEMENT_CONFIRMATION_PENDING" ||
    code === "ORDER_REMAINDER_UNLOCK_PENDING" ||
    status === "processing" ||
    status === "settlement_pending"
  ) {
    return done("pending_confirmation");
  }

  const settlement = data?.settlement && typeof data.settlement === "object"
    ? data.settlement
    : null;
  const declared = typeof settlement?.evidenceState === "string" &&
    KNOWN_STATES.has(settlement.evidenceState)
    ? settlement.evidenceState as SettlementEvidenceState
    : null;
  const settlementType = typeof settlement?.type === "string" ? settlement.type : null;

  if (
    data?.evmHtlcSession?.id ||
    (typeof rawTxid === "string" && rawTxid.startsWith("htlc-pending-")) ||
    declared === "htlc_pending" ||
    ((settlementType === "evm_htlc" || settlementType === "utxo_htlc") &&
      declared !== "confirmed_onchain")
  ) {
    return { state: "htlc_pending", txid: null, explorerUrl: null, matched };
  }

  if (
    (typeof rawTxid === "string" && rawTxid.startsWith("local:")) ||
    declared === "local_record_only" ||
    settlement?.wasRealBroadcast === false
  ) {
    return { state: "local_record_only", txid: null, explorerUrl: null, matched };
  }

  if (txid) {
    // A declared/confirmed claim needs a real hash and no contrary broadcast
    // flag; the Ethereum order-book path waits for confirmations + the
    // OrderSettled event before responding, so its type is also proof.
    if (declared === "confirmed_onchain" || settlementType === "evm_orderbook") {
      return done("confirmed_onchain");
    }
    return done("broadcast_unconfirmed");
  }

  if (declared && declared !== "confirmed_onchain" && declared !== "broadcast_unconfirmed") {
    return done(declared);
  }
  if (matched || status === "filled" || status === "partial") {
    return done("ledger_recorded");
  }
  if (status === "open" || data?.matched === false) return done("open");
  return done("unknown");
}

export function settlementEvidenceCopy(state: SettlementEvidenceState): {
  title: string;
  detail: string;
} {
  switch (state) {
    case "confirmed_onchain":
      return {
        title: "Settlement confirmed on-chain",
        detail: "The settlement transaction and event were verified at the required confirmation depth.",
      };
    case "broadcast_unconfirmed":
      return {
        title: "Settlement transaction broadcast",
        detail: "A transaction hash was recorded. Confirmation and finality have not been verified yet — check the order status before assuming funds moved.",
      };
    case "local_record_only":
      return {
        title: "Matched — recorded in your OrahDEX balance",
        detail: "No on-chain broadcast was verified for this fill; the settlement reference is a local record only.",
      };
    case "htlc_pending":
      return {
        title: "Matched — HTLC settlement pending",
        detail: "The counterparty matched, but the HTLC lock/claim lifecycle has not completed. Funds have not settled yet.",
      };
    case "pending_confirmation":
      return {
        title: "Settlement confirmation pending",
        detail: "Settlement proof was saved and is being reconciled. Do not resubmit this order.",
      };
    case "ledger_recorded":
      return {
        title: "Matched — recorded in your OrahDEX balance",
        detail: "This response carries no on-chain transaction evidence for the fill.",
      };
    case "open":
      return {
        title: "Order open",
        detail: "Waiting for a matching counter-order. Nothing has settled.",
      };
    default:
      return {
        title: "Settlement status unknown",
        detail: "The response did not include verifiable settlement evidence. Check the order status; do not resubmit.",
      };
  }
}
