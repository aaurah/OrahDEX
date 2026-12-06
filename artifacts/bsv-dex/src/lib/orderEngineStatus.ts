import type { TradingReadinessResponse } from "./ethereumOrderbookReadiness";

export const ORDER_ENGINE_STATUS_SYMBOL = "A8/ETH";
export const ORDER_ENGINE_STATUS_QUERY = "symbol=A8%2FETH&walletChainId=1";

export interface OrderEngineStatus {
  status: "ready" | "disabled" | "unknown";
  detail: string;
}

/** A read-only capability check for one explicit route, not a worker heartbeat
 * or a promise that an order will fill. Missing evidence never means ready.
 */
export function getOrderEngineStatus(readiness: TradingReadinessResponse | null): OrderEngineStatus {
  const unknown: OrderEngineStatus = {
    status: "unknown",
    detail: "Ethereum A8/ETH readiness unavailable. This is not a synthetic-liquidity bot check.",
  };
  if (!readiness || readiness.symbol !== ORDER_ENGINE_STATUS_SYMBOL) return unknown;
  const activation = readiness.activation;
  const flags = [
    ["matcherEnabled", "Order matching is disabled or paused."],
    ["escrowEnabled", "Ethereum escrow is disabled or paused."],
    ["mainnetRpcVerified", "Ethereum Mainnet RPC verification did not pass."],
    ["escrowInterfaceVerified", "Escrow contract interface verification did not pass."],
    ["relayerGasReady", "Relayer readiness did not pass."],
  ] as const;
  if (!activation || flags.some(([key]) => typeof activation[key] !== "boolean")) return unknown;
  for (const [key, reason] of flags) {
    if (activation[key] !== true) return { status: "disabled", detail: `Ethereum A8/ETH: ${reason}` };
  }
  const route = readiness.routes?.ethereumWalletOrderbook;
  if (!route || typeof route.available !== "boolean" || typeof route.canPlaceLimit !== "boolean"
      || typeof route.walletCompatible !== "boolean" || !readiness.pairIdentity) return unknown;
  if (!route.available || !route.canPlaceLimit || !route.walletCompatible
      || readiness.pairIdentity.state !== "verified"
      || readiness.pairIdentity.canonicalNetwork?.chainId !== 1) {
    return { status: "disabled", detail: "Ethereum A8/ETH is not an eligible wallet-funded limit-order route." };
  }
  const checks = [
    "ethereumMainnet", "sameChainCounterparty", "activePricedPair",
    "verifiedEscrowInterface", "canonicalTokenContractsAndDecimals", "confirmedWalletLock",
    "signedLimitPriceProtection", "boundedOnchainFee", "makerRefundAndRecovery",
  ];
  if (!route.checks || checks.some(key => typeof route.checks[key] !== "boolean")) return unknown;
  if (checks.some(key => route.checks[key] !== true)) {
    return { status: "disabled", detail: "Ethereum A8/ETH settlement safety checks did not all pass." };
  }
  if (typeof route.immediateLiquidity !== "boolean") return unknown;
  return {
    status: "ready",
    detail: `Ethereum A8/ETH limit-order route checks passed. ${
      route.immediateLiquidity
        ? "Resting customer orders are reported; a fill is not guaranteed."
        : "No immediate customer liquidity is reported; orders may wait."
    } Other pairs require their own checks. Wallet authorization, balances and gas are checked when placing an order.`,
  };
}
