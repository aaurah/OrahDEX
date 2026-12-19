/**
 * External venue routing is not a funded order-book settlement path.
 * Keep the exported entry point fail-closed for any legacy or future caller.
 * Provider swaps remain available only through the separate Swap flow.
 */

export interface LeAutoRouteParams {
  orderId:       string;
  walletAddress: string;
  symbol:        string;
  side:          "buy" | "sell";
  quantity:      number;
  lockAmount:    number;
  fundingRef:    string;
  feeRate:       number;
}

export interface LeAutoRouteResult {
  ok:              boolean;
  filledQty:       number;
  fillPrice:       number;
  fillValue:       number;
  leTransactionId?: string;
  venue?:          string;
  error?:          string;
}

export async function attemptLeAutoRoute(
  _params: LeAutoRouteParams,
): Promise<LeAutoRouteResult> {
  return {
    ok: false,
    filledQty: 0,
    fillPrice: 0,
    fillValue: 0,
    error: "Automatic venue routing is disabled. Use the separate Swap route for provider swaps.",
  };
}
