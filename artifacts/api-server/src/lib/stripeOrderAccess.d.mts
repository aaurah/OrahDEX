type StripeOrderAccessRow = Record<string, unknown> & {
  user_wallet?: unknown;
  wallet_address?: unknown;
  status?: unknown;
  fulfillment_state?: unknown;
  fulfillment_event_id?: unknown;
  le_transaction_id?: unknown;
  le_deposit_address?: unknown;
  ss_transaction_id?: unknown;
  ss_deposit_address?: unknown;
};

export function stripeOrderBelongsToWallet(
  order: StripeOrderAccessRow,
  walletAddress: string,
): boolean;

export function stripeOrderCancellationBlocker(order: StripeOrderAccessRow): string | null;

export function stripeOrderStatusView(
  row: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null;
