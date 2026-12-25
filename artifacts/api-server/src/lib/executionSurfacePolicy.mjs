/**
 * Routes without a complete, independently verified payment/settlement and
 * recovery lifecycle remain unavailable. This policy is code-owned: provider
 * credentials or trading flags cannot re-enable these paths.
 */
export const EXECUTION_SURFACE_AVAILABILITY = Object.freeze({
  stripePaymentIntents: false,
  stripeProviderFulfillment: false,
  coinbaseOnrampTokens: false,
  thirdPartyFiatOnramps: false,
  bridgeTransactions: false,
  openOceanSwapCalldata: false,
});

export function isExecutionSurfaceAvailable(surface) {
  return EXECUTION_SURFACE_AVAILABILITY[surface] === true;
}

export function executionSurfaceUnavailable(surface) {
  const messages = {
    stripePaymentIntents: "Card purchases are unavailable until payment-to-provider fulfillment and refund recovery are verified.",
    stripeProviderFulfillment: "Paid orders are held for review; provider fulfillment is unavailable.",
    coinbaseOnrampTokens: "Coinbase on-ramp checkout is unavailable until the destination is bound to an authenticated wallet.",
    thirdPartyFiatOnramps: "Third-party fiat purchases are unavailable until purchase, refund, and delivery safeguards are verified.",
    bridgeTransactions: "Bridge transaction execution is unavailable until recipient and route authorization are independently verified.",
    openOceanSwapCalldata: "OpenOcean swap calldata is unavailable; quote-only estimates do not authorize a wallet transaction.",
  };
  return {
    available: false,
    code: "EXECUTION_SURFACE_UNAVAILABLE",
    error: messages[surface] ?? "This execution route is unavailable.",
  };
}
