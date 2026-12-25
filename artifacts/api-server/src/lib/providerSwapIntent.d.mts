export type ProviderSwapExecutionRoute = {
  providerId: string | null;
  from: string | null;
  fromNetwork: string | null;
  fromTicker: string | null;
  to: string | null;
  toNetwork: string | null;
  toTicker: string | null;
};

export type ProviderSwapExecutionDecision = {
  allowed: false;
  code:
    | "ROUTE_EXECUTION_NOT_VERIFIED"
    | "PROVIDER_ROUTE_UNSUPPORTED"
    | "PROVIDER_ROUTE_IDENTITY_INCOMPLETE";
  error: string;
  orderCreated: false;
  retrySafe: true;
  executionStatus: "quote_only";
  route: ProviderSwapExecutionRoute;
  reason?: string;
};

export function providerSwapExecutionDecision(
  input?: Record<string, unknown>,
): ProviderSwapExecutionDecision;
