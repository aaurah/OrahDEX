/** Monotonic Stripe reconciliation transitions. Historical/provider-backed
 * states are never overwritten by delayed success/failure events. */
export const STRIPE_SUCCEEDED_FROM = Object.freeze(["pending", "failed"]);
export const STRIPE_FAILED_FROM = Object.freeze(["pending"]);
export const STRIPE_TERMINAL = Object.freeze(["refunded", "disputed"]);

export function stripeWebhookTransitionAllowed(eventType, status) {
  const current = String(status ?? "").toLowerCase();
  if (eventType === "payment_intent.succeeded") return STRIPE_SUCCEEDED_FROM.includes(current);
  if (eventType === "payment_intent.payment_failed") return STRIPE_FAILED_FROM.includes(current);
  if (eventType === "charge.refunded" || eventType === "charge.dispute.created") {
    return !STRIPE_TERMINAL.includes(current);
  }
  return false;
}

export function stripePaymentMatchesOrder(paymentIntent, order) {
  const amount = paymentIntent?.amount_received ?? paymentIntent?.amount;
  return Number.isSafeInteger(amount) && amount > 0 &&
    amount === Number(order?.fiat_amount_cents) &&
    String(paymentIntent?.currency ?? "").toLowerCase() ===
      String(order?.fiat_currency ?? "").toLowerCase();
}
