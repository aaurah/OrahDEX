export function stripeOrderBelongsToWallet(order, walletAddress) {
  if (typeof walletAddress !== "string" || !walletAddress.trim()) return false;
  const wallet = walletAddress.trim();
  const isEvm = /^0x[0-9a-fA-F]{40}$/.test(wallet);
  const normalize = (value) => {
    const stored = String(value ?? "");
    return isEvm ? stored.toLowerCase() : stored;
  };
  const expected = normalize(wallet);
  return [order?.user_wallet, order?.wallet_address]
    .some((candidate) => candidate && normalize(candidate) === expected);
}

export function stripeOrderCancellationBlocker(order) {
  const status = String(order?.status ?? "").toLowerCase();
  if (!new Set(["pending", "failed", "canceled", "cancelled"]).has(status)) {
    return `Cannot cancel a ${status} order — completed and processing purchases are permanent.`;
  }
  const fulfillmentState = String(order?.fulfillment_state ?? "idle").toLowerCase();
  if (!["idle", "rejected"].includes(fulfillmentState) ||
      order?.le_transaction_id ||
      order?.le_deposit_address ||
      order?.ss_transaction_id ||
      order?.ss_deposit_address ||
      (fulfillmentState === "idle" && order?.fulfillment_event_id)) {
    return "Cannot cancel an order with an active or unresolved provider fulfillment.";
  }
  return null;
}

const STATUS_FIELDS = [
  "id",
  "coin_symbol",
  "fiat_amount_cents",
  "fiat_currency",
  "crypto_amount",
  "exchange_rate",
  "fee_usd",
  "status",
  "payment_method",
  "error_message",
  "provider",
  "le_status",
  "ss_status",
  "le_transaction_id",
  "le_deposit_address",
  "le_deposit_extra_id",
  "ss_transaction_id",
  "ss_deposit_address",
  "ss_deposit_extra_id",
  "fulfilled_at",
  "created_at",
  "updated_at",
];

export function stripeOrderStatusView(row) {
  if (!row || typeof row !== "object") return null;
  return Object.fromEntries(STATUS_FIELDS
    .filter((field) => Object.hasOwn(row, field))
    .map((field) => [field, row[field]]));
}
