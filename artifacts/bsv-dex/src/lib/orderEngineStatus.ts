import type { TradingReadinessResponse } from "./ethereumOrderbookReadiness";

export const ORDER_ENGINE_STATUS_SYMBOL = "A8/ETH";
export const ORDER_ENGINE_STATUS_QUERY = "symbol=A8%2FETH&walletChainId=1";
export interface CloudflareOrderEngineStatus {
  backend: "cloudflare-orderbook";
  chainId: number;
  available: boolean;
  supportedPairs: string[];
  reason?: string;
  blockers?: Array<{ code: string; message: string }>;
}
export type OrderEngineReadiness = TradingReadinessResponse | CloudflareOrderEngineStatus;

export interface OrderEngineStatus {
  status: "ready" | "disabled" | "unknown";
  detail: string;
}

/** A read-only capability check for one explicit route, not a worker heartbeat
 * or a promise that an order will fill. Missing evidence never means ready.
 */
export function getOrderEngineStatus(readiness: OrderEngineReadiness | null): OrderEngineStatus {
  if (readiness && "backend" in readiness && readiness.backend === "cloudflare-orderbook") {
    if (readiness.chainId !== 1 || typeof readiness.available !== "boolean" ||
        !Array.isArray(readiness.supportedPairs) || readiness.supportedPairs.some(pair => typeof pair !== "string")) {
      return { status: "unknown", detail: "Cloudflare orderbook readiness could not be verified. No Replit readiness was substituted." };
    }
    if (!readiness.available || !readiness.supportedPairs.includes(ORDER_ENGINE_STATUS_SYMBOL) ||
        (Array.isArray(readiness.blockers) && readiness.blockers.length > 0)) {
      return {
        status: "disabled",
        detail: `Cloudflare A8/ETH orderbook is disabled or not configured. ${
          readiness.reason || "This separate backend has not reported an enabled settlement route."
        } Replit readiness does not enable Cloudflare trading.`,
      };
    }
    return {
      status: "ready",
      detail: "Cloudflare A8/ETH backend reports the limit-order route available. Liquidity and fills are not verified by this check. Wallet, funding and settlement checks still apply.",
    };
  }
  const replit = readiness as TradingReadinessResponse | null;
  const unknown: OrderEngineStatus = {
    status: "unknown",
    detail: "Ethereum A8/ETH readiness unavailable. This is not a synthetic-liquidity bot check.",
  };
  if (!replit || replit.symbol !== ORDER_ENGINE_STATUS_SYMBOL) return unknown;
  const activation = replit.activation;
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
  const route = replit.routes?.ethereumWalletOrderbook;
  if (!route || typeof route.available !== "boolean" || typeof route.routeAvailable !== "boolean"
      || typeof route.pilotEligible !== "boolean" || typeof route.canPlaceLimit !== "boolean"
      || typeof route.walletCompatible !== "boolean" || !replit.pairIdentity
      || !replit.spotPilot || typeof replit.spotPilot.allowed !== "boolean") return unknown;
  if (!replit.spotPilot.allowed || !route.routeAvailable || !route.available
      || !route.pilotEligible || !route.walletCompatible
      || replit.pairIdentity.state !== "verified"
      || replit.pairIdentity.canonicalNetwork?.chainId !== 1) {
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
    detail: `Ethereum A8/ETH pilot route checks passed for an allowlisted pilot wallet. ${
      route.immediateLiquidity
        ? "Resting customer orders are reported; a fill is not guaranteed."
        : "No immediate customer liquidity is reported; orders may wait."
    } Other pairs require their own checks. Wallet eligibility, preflight order-size caps, authorization, balances and gas are checked when placing an order.`,
  };
}
