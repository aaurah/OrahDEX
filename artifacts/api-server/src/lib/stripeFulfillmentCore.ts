export type StripeFulfillmentState = "accepted" | "rejected" | "review";
export type StripeFulfillmentSource = "stripe_webhook" | "admin";

export interface StripeFulfillmentOrder {
  id: string;
  stripe_payment_intent_id: string | null;
  wallet_address: string;
  coin_symbol: string;
  fiat_amount_cents: number | string;
  provider: string | null;
}

export interface StripeFulfillmentOutcome {
  state: StripeFulfillmentState;
  providerTransactionId?: string | null;
  depositAddress?: string | null;
  depositExtraId?: string | null;
  cryptoAmount?: string | null;
  error?: string;
}

export interface StripeFulfillmentAttempt {
  orderId: string;
  paymentIntentId: string;
  paidAmountCents: number;
  eventId?: string | null;
  attemptId: string;
  source: StripeFulfillmentSource;
  retryRejected?: boolean;
}

export type StripeFulfillmentClaim =
  | { kind: "claimed"; order: StripeFulfillmentOrder }
  | { kind: "not_found" }
  | { kind: "amount_mismatch" }
  | { kind: "duplicate_event" }
  | { kind: "ineligible"; currentState?: string };

export interface StripeFulfillmentStore {
  claim(attempt: StripeFulfillmentAttempt): Promise<StripeFulfillmentClaim>;
  recordOutcome(
    attempt: StripeFulfillmentAttempt,
    order: StripeFulfillmentOrder,
    outcome: StripeFulfillmentOutcome,
  ): Promise<void>;
}

export interface StripeFulfillmentResult {
  action: StripeFulfillmentState | "not_found" | "duplicate_event" | "ineligible" | "amount_mismatch";
  orderId: string;
  attemptId: string;
  detail?: string;
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "Unknown provider error");
  return message.replace(/[\r\n\t]+/g, " ").slice(0, 500);
}

export function classifyProviderFailure(
  status: number,
  requestMayHaveReachedProvider = true,
): "rejected" | "review" {
  if (!requestMayHaveReachedProvider) return "rejected";
  if (status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)) {
    return "rejected";
  }
  return "review";
}

export async function claimAndRunStripeFulfillment(
  attempt: StripeFulfillmentAttempt,
  dependencies: {
    store: StripeFulfillmentStore;
    createExchange(order: StripeFulfillmentOrder): Promise<StripeFulfillmentOutcome>;
  },
): Promise<StripeFulfillmentResult> {
  const claim = await dependencies.store.claim(attempt);
  if (claim.kind !== "claimed") {
    return {
      action: claim.kind,
      orderId: attempt.orderId,
      attemptId: attempt.attemptId,
      detail: claim.kind === "ineligible" ? claim.currentState : undefined,
    };
  }

  let outcome: StripeFulfillmentOutcome;
  try {
    outcome = await dependencies.createExchange(claim.order);
  } catch (error) {
    outcome = { state: "review", error: safeErrorMessage(error) };
  }

  if (outcome.state === "accepted" && (
    !outcome.providerTransactionId?.trim() ||
    !outcome.depositAddress?.trim()
  )) {
    outcome = {
      ...outcome,
      state: "review",
      error: outcome.error || "Provider accepted the request but returned incomplete exchange details.",
    };
  }

  if (outcome.state === "rejected" && (
    outcome.providerTransactionId?.trim() ||
    outcome.depositAddress?.trim()
  )) {
    outcome = {
      ...outcome,
      state: "review",
      error: outcome.error || "Provider rejection included exchange details; reconcile before retrying.",
    };
  }

  if (outcome.error) outcome.error = safeErrorMessage(outcome.error);
  await dependencies.store.recordOutcome(attempt, claim.order, outcome);
  return {
    action: outcome.state,
    orderId: attempt.orderId,
    attemptId: attempt.attemptId,
    detail: outcome.error,
  };
}
