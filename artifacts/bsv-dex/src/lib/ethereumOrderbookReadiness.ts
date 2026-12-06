export interface TradingReadinessResponse {
  symbol: string;
  pairIdentity: {
    state: "verified" | "unresolved" | "not_listed";
    canonicalNetwork: { family: "evm"; chainId: 1; name: "Ethereum" } | null;
    assets: Array<{ symbol: string; address: string | null; decimals: number }>;
    reason: string;
  };
  activation?: {
    matcherEnabled: boolean;
    escrowEnabled: boolean;
    relayerGasReady: boolean;
    relayerStatus?: "ready" | "not_checked" | "relayer_unavailable"
      | "balance_unreadable" | "gas_price_unreadable" | "insufficient_gas";
    mainnetRpcVerified: boolean;
    escrowInterfaceVerified: boolean;
  };
  routes: {
    ethereumWalletOrderbook: {
      available: boolean;
      walletCompatible: boolean;
      reason: string;
      checks: Record<string, boolean>;
      canPlaceLimit: boolean;
      immediateLiquidity: boolean;
      immediateLiquidityNote: string;
      feeBps: number | null;
      assets: Array<{ symbol: string; address: string | null; decimals: number }>;
    };
    walletToWalletOrderbook: {
      available: boolean;
      route: string | null;
      chainId: number | null;
      feeBps: number | null;
      reason: string;
    };
    orderbook: {
      state: "unavailable" | "empty" | "resting_orders";
      eligibleOrderCount: number;
      note: string;
    };
  };
  networkCoverage: {
    evm: Array<{ chainId: number; name: string; orderbook: string; reason: string }>;
    nonEvm: Array<{ id: string; name: string; orderbook: string; reason: string }>;
  };
}

export function getEthereumOrderbookBlockerMessage(
  readiness: TradingReadinessResponse | undefined,
  walletChainId: number | null | undefined,
  requestFailed = false,
): string | null {
  if (walletChainId != null && walletChainId !== 1) {
    return "Switch wallet to Ethereum Mainnet (chain ID 1) to use this wallet-escrow market.";
  }
  if (walletChainId == null) {
    return "Connect and verify your wallet on Ethereum Mainnet (chain ID 1) to use this wallet-escrow market.";
  }
  if (requestFailed || !readiness) {
    return "Ethereum orderbook readiness could not be verified. New wallet-funded orders are disabled.";
  }

  const activation = readiness.activation;
  if (!activation) {
    return "Ethereum orderbook readiness could not be verified. New wallet-funded orders are disabled.";
  }
  if (!activation.matcherEnabled) {
    return "Ethereum wallet order matching is disabled or paused by admin.";
  }
  if (!activation.escrowEnabled) {
    return "Ethereum wallet escrow is disabled or paused by admin.";
  }
  if (!activation.mainnetRpcVerified || !activation.escrowInterfaceVerified) {
    return "Ethereum Mainnet RPC or escrow contract interface verification failed.";
  }
  if (!activation.relayerGasReady) {
    switch (activation.relayerStatus) {
      case "insufficient_gas":
        return "Trading is paused: the exchange settlement relayer needs more Ethereum gas reserve. Your wallet balance is not the problem. An administrator must fund the configured relayer; do not send funds to an address from a message.";
      case "relayer_unavailable":
        return "Trading is paused: the exchange settlement relayer is missing or invalid. An administrator must check its secure configuration. Do not share wallet keys or seed phrases.";
      case "balance_unreadable":
        return "Trading is paused: the server could not read the settlement relayer's Ethereum gas balance. The server RPC must recover before trading can resume.";
      case "gas_price_unreadable":
        return "Trading is paused: the server could not verify a valid Ethereum gas price. Gas checks must pass before trading can resume.";
    }
    return "Ethereum relayer or gas reserve readiness check did not pass.";
  }

  const route = readiness.routes.ethereumWalletOrderbook;
  if (
    readiness.pairIdentity.state !== "verified" ||
    route.checks.activePricedPair === false ||
    route.checks.canonicalTokenContractsAndDecimals === false
  ) {
    return "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.";
  }
  if (!route.available || !route.walletCompatible) {
    return route.reason || "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.";
  }
  return null;
}
