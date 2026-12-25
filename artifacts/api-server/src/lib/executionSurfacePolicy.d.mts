export type ExecutionSurface =
  | "stripePaymentIntents"
  | "stripeProviderFulfillment"
  | "coinbaseOnrampTokens"
  | "thirdPartyFiatOnramps"
  | "bridgeTransactions"
  | "openOceanSwapCalldata";

export const EXECUTION_SURFACE_AVAILABILITY: Readonly<Record<ExecutionSurface, false>>;
export function isExecutionSurfaceAvailable(surface: ExecutionSurface): boolean;
export function executionSurfaceUnavailable(surface: ExecutionSurface): {
  available: false;
  code: "EXECUTION_SURFACE_UNAVAILABLE";
  error: string;
};
