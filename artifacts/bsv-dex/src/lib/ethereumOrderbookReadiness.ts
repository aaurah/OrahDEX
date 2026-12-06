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
  if (!activation || !readiness.pairIdentity || !readiness.routes?.ethereumWalletOrderbook?.checks) {
    return "Ethereum orderbook readiness could not be verified. New wallet-funded orders are disabled.";
  }
  if (activation.matcherEnabled !== true) {
    return "Ethereum wallet order matching is disabled or paused by admin.";
  }
  if (activation.escrowEnabled !== true) {
    return "Ethereum wallet escrow is disabled or paused by admin.";
  }
  if (activation.mainnetRpcVerified !== true || activation.escrowInterfaceVerified !== true) {
    return "Ethereum Mainnet RPC or escrow contract interface verification failed.";
  }
  if (activation.relayerGasReady !== true) {
    return "Ethereum relayer or gas reserve readiness check did not pass.";
  }

  const route = readiness.routes.ethereumWalletOrderbook;
  if (
    readiness.pairIdentity.state !== "verified" ||
    route.checks.activePricedPair !== true ||
    route.checks.canonicalTokenContractsAndDecimals !== true
  ) {
    return "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.";
  }
  if (route.available !== true || route.walletCompatible !== true || route.canPlaceLimit !== true) {
    return route.reason || "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.";
  }
  return null;
}
