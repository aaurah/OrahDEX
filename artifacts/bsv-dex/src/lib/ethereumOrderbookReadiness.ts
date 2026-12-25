export interface TradingReadinessResponse {
  symbol: string;
  spotPilot?: {
    allowed: boolean;
    code: string | null;
    error: string | null;
    counterpartyWarning?: { code: string; error: string } | null;
  };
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
    relayerReason?:
      | "matching_disabled"
      | "escrow_not_verified"
      | "relayer_not_configured"
      | "relayer_not_authorised"
      | "escrow_paused"
      | "relayer_gas_low"
      | "relayer_check_failed"
      | null;
    relayerStatus?: "ready" | "not_checked" | "relayer_unavailable"
      | "balance_unreadable" | "gas_price_unreadable" | "insufficient_gas";
    mainnetRpcVerified: boolean;
    escrowInterfaceVerified: boolean;
  };
  routes: {
    ethereumWalletOrderbook: {
      available: boolean;
      routeAvailable?: boolean;
      pilotEligible?: boolean;
      walletEligible?: boolean | null;
      placeability?: {
        state: string;
        code: string | null;
        reason: string;
        orderSizeChecked: boolean;
      };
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
      routeAvailable?: boolean;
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

export interface CloudflareOrderbookConfig {
  backend?: string;
  chainId?: number;
  available?: boolean;
  address?: string;
  supportedPairs?: unknown;
  feeBps?: number;
  reason?: string;
}

const ORDERBOOK_REASON_LABELS: Record<string, string> = {
  matching_disabled: "Ethereum wallet order matching is disabled or paused by admin.",
  escrow_not_verified: "The Ethereum escrow contract could not be verified on Mainnet.",
  relayer_not_configured: "The Ethereum settlement relayer signing key is not configured on the server.",
  relayer_not_authorised: "The Ethereum settlement relayer is not authorised on the escrow contract.",
  escrow_paused: "Ethereum escrow settlement is paused by the contract owner. Cancellation remains available.",
  relayer_gas_low: "The Ethereum settlement relayer wallet has too little ETH for gas.",
  relayer_check_failed: "Ethereum relayer readiness could not be checked.",
};

/**
 * Backends describe disabled routes with machine codes and with plain
 * sentences. Never render a code as UI copy: known codes become sentences,
 * unknown code-shaped values fall back, and ordinary sentences pass through.
 */
export function formatOrderbookReason(reason: unknown, fallback: string): string {
  if (typeof reason !== "string") return fallback;
  const text = reason.trim();
  if (!text) return fallback;
  const label = ORDERBOOK_REASON_LABELS[text];
  if (label) return label;
  if (/^[a-z][a-z0-9_]*$/.test(text)) return fallback;
  return text;
}

/** The Pages order API is a separate venue; its own escrow config is the gate. */
export function getCloudflareOrderbookBlockerMessage(
  config: CloudflareOrderbookConfig | undefined,
  symbol: string,
  walletChainId: number | null | undefined,
  requestFailed = false,
): string | null {
  if (walletChainId !== 1) return walletChainId == null
    ? "Connect and verify your wallet on Ethereum Mainnet (chain ID 1) to use this wallet-escrow market."
    : "Switch wallet to Ethereum Mainnet (chain ID 1) to use this wallet-escrow market.";
  if (requestFailed || !config || config.backend !== "cloudflare-orderbook") {
    return "Cloudflare orderbook readiness could not be verified. New wallet-funded orders are disabled.";
  }
  if (config.available !== true || config.chainId !== 1) {
    return formatOrderbookReason(
      config.reason,
      "Cloudflare Ethereum escrow is disabled or not configured. New wallet-funded orders are disabled.",
    );
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(config.address ?? "") || /^0x0{40}$/i.test(config.address ?? "") ||
      !Number.isInteger(config.feeBps) || config.feeBps! < 0 || config.feeBps! > 200 ||
      !Array.isArray(config.supportedPairs) ||
      !config.supportedPairs.some(pair => typeof pair === "string" && pair.toUpperCase() === symbol.toUpperCase())) {
    return "Cloudflare escrow contract or pair support could not be verified. New wallet-funded orders are disabled.";
  }
  return null;
}

/** Recheck the order-owning backend immediately before requesting a wallet lock. */
export async function verifyCloudflareOrderbookBeforeLock(
  apiBase: string,
  symbol: string,
  walletChainId: number | null | undefined,
  expected: CloudflareOrderbookConfig,
): Promise<void> {
  const url = `${apiBase.replace(/\/$/, "")}/orders/evm-settlement/config`;
  let current: CloudflareOrderbookConfig;
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("Orderbook config request failed");
    current = await response.json() as CloudflareOrderbookConfig;
  } catch {
    throw new Error("Cloudflare orderbook readiness could not be verified. No escrow lock was requested.");
  }
  const blocker = getCloudflareOrderbookBlockerMessage(current, symbol, walletChainId);
  if (blocker) throw new Error(`${blocker} No escrow lock was requested.`);
  if (current.address?.toLowerCase() !== expected.address?.toLowerCase() ||
      current.feeBps !== expected.feeBps) {
    throw new Error("Cloudflare escrow configuration changed. No escrow lock was requested. Refresh and try again.");
  }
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
  const route = readiness.routes?.ethereumWalletOrderbook;
  if (!activation || !route || !readiness.spotPilot ||
      typeof readiness.spotPilot.allowed !== "boolean" ||
      typeof route.routeAvailable !== "boolean" ||
      typeof route.pilotEligible !== "boolean" ||
      !(route.walletEligible === null || typeof route.walletEligible === "boolean") ||
      !route.placeability || route.placeability.orderSizeChecked !== false ||
      typeof route.canPlaceLimit !== "boolean") {
    return "Ethereum orderbook readiness could not be verified. New wallet-funded orders are disabled.";
  }
  if (readiness.pairIdentity.state !== "verified") {
    return "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.";
  }
  if (!readiness.spotPilot.allowed) {
    return formatOrderbookReason(
      route.placeability.reason || readiness.spotPilot.error,
      "The staged Ethereum pilot is not available. New wallet-funded orders are disabled.",
    );
  }
  if (!route.pilotEligible) {
    return formatOrderbookReason(
      route.placeability.reason,
      "This pair is not in the current Ethereum pilot rollout.",
    );
  }
  if (route.walletEligible === null) {
    return "Connect the allowlisted pilot wallet on Ethereum mainnet to place an order.";
  }
  if (route.walletEligible !== true) {
    return "This wallet is not in the current Ethereum pilot rollout.";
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
    if (activation.relayerReason === "escrow_paused") {
      return "Ethereum escrow settlement is paused by the contract owner. New orders are disabled; cancellation remains available.";
    }
    if (activation.relayerReason === "relayer_not_authorised") {
      return "The Ethereum settlement relayer is not authorised on the escrow contract. Wallet trading stays disabled until the contract owner authorises it.";
    }
    if (activation.relayerReason === "relayer_not_configured") {
      return "The Ethereum settlement relayer signing key is not configured on the server. Wallet trading stays disabled until an operator sets it.";
    }
    if (activation.relayerReason === "relayer_gas_low") {
      return "The Ethereum settlement relayer wallet has too little ETH for gas. Wallet trading re-enables automatically once that wallet is funded.";
    }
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

  if (
    route.checks.activePricedPair === false ||
    route.checks.canonicalTokenContractsAndDecimals === false
  ) {
    return "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.";
  }
  if (!route.routeAvailable || !route.available || !route.walletCompatible) {
    return formatOrderbookReason(
      route.placeability.reason || route.reason,
      "No verified wallet-orderbook escrow settlement and refund/recovery path for this pair or network.",
    );
  }
  if (!route.canPlaceLimit) {
    return formatOrderbookReason(
      route.placeability.reason,
      "This wallet cannot place an Ethereum pilot order yet.",
    );
  }
  return null;
}
