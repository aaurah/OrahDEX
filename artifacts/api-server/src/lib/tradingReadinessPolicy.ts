export interface EthereumOrderbookEvidence {
  walletChainId?: number | null;
  counterpartyChainId: number;
  activePricedPair: boolean;
  ethereumRpcVerified: boolean;
  escrowInterfaceVerified: boolean;
  canonicalAssetsVerified: boolean;
  confirmedWalletLockSupported: boolean;
  signedLimitProtectionSupported: boolean;
  feeReadAndBounded: boolean;
  makerRefundRecoverySupported: boolean;
}

export interface EthereumOrderbookDecision {
  available: boolean;
  walletCompatible: boolean;
  state: "ready" | "unavailable";
  reason: string;
  checks: Record<string, boolean>;
}

export interface PairAssetIdentity {
  symbol: string;
  address: string | null;
  decimals: number;
}

export interface PairNetworkIdentity {
  state: "verified" | "unresolved" | "not_listed";
  canonicalNetwork: { family: "evm"; chainId: 1; name: "Ethereum" } | null;
  assets: PairAssetIdentity[];
  reason: string;
}

export function resolvePairNetworkIdentity(input: {
  marketExists: boolean;
  expectedAssets: [string, string];
  verifiedEthereumAssets: Array<PairAssetIdentity | null>;
}): PairNetworkIdentity {
  if (!input.marketExists) {
    return {
      state: "not_listed",
      canonicalNetwork: null,
      assets: [],
      reason: "This pair is not present in the market listing. No wallet-to-wallet route is enabled.",
    };
  }

  const assets = input.verifiedEthereumAssets;
  const assetsMatchPair =
    assets.length === 2 &&
    assets.every((asset, index) => {
      if (!asset) return false;
      const addressIdentityValid = asset.address === null
        ? asset.symbol.toUpperCase() === "ETH"
        : /^0x[0-9a-fA-F]{40}$/.test(asset.address) && !/^0x0{40}$/i.test(asset.address);
      return asset.symbol.toUpperCase() === input.expectedAssets[index]?.toUpperCase() &&
        asset.decimals === 18 &&
        addressIdentityValid;
    });

  if (assetsMatchPair) {
    return {
      state: "verified",
      canonicalNetwork: { family: "evm", chainId: 1, name: "Ethereum" },
      assets: assets as PairAssetIdentity[],
      reason: "Both pair assets have verified Ethereum identities.",
    };
  }

  return {
    state: "unresolved",
    canonicalNetwork: null,
    assets: [],
    reason: "This pair remains listed, but its canonical chain and token identities are not verified for wallet-to-wallet orderbook settlement. A ticker alone does not identify a network.",
  };
}

export function evaluateEthereumOrderbookReadiness(
  evidence: EthereumOrderbookEvidence,
): EthereumOrderbookDecision {
  const checks = {
    ethereumMainnet: evidence.ethereumRpcVerified,
    sameChainCounterparty: evidence.counterpartyChainId === 1,
    activePricedPair: evidence.activePricedPair,
    verifiedEscrowInterface: evidence.escrowInterfaceVerified,
    canonicalTokenContractsAndDecimals: evidence.canonicalAssetsVerified,
    confirmedWalletLock: evidence.confirmedWalletLockSupported,
    signedLimitPriceProtection: evidence.signedLimitProtectionSupported,
    boundedOnchainFee: evidence.feeReadAndBounded,
    makerRefundAndRecovery: evidence.makerRefundRecoverySupported,
  };

  const failedCheck = Object.entries(checks).find(([, passed]) => !passed)?.[0];
  const available = !failedCheck;
  const walletCompatible = available && evidence.walletChainId === 1;

  const reason = !available
    ? readinessReason(failedCheck!)
    : evidence.walletChainId == null
      ? "Connect and verify a wallet on Ethereum mainnet before placing this order."
      : evidence.walletChainId !== 1
      ? "This wallet is on another chain. Ethereum escrow orders require both traders on Ethereum mainnet."
      : "Ethereum wallet-funded limit orders are available for this verified pair. A resting order is not a guaranteed immediate fill.";

  return {
    available,
    walletCompatible,
    state: available ? "ready" : "unavailable",
    reason,
    checks,
  };
}

function readinessReason(check: string): string {
  switch (check) {
    case "ethereumMainnet":
      return "Ethereum mainnet RPC identity could not be verified.";
    case "sameChainCounterparty":
      return "Cross-chain EVM orderbook settlement is not enabled; both orders must settle on Ethereum mainnet.";
    case "activePricedPair":
      return "This pair is not an active, priced Ethereum spot market eligible for wallet escrow.";
    case "verifiedEscrowInterface":
      return "The deployed Ethereum orderbook escrow interface or relayer readiness could not be verified.";
    case "canonicalTokenContractsAndDecimals":
      return "The pair's canonical Ethereum token contracts and on-chain decimals could not be verified.";
    case "confirmedWalletLock":
      return "Ethereum wallet order matching is disabled or its relayer/gas readiness check did not pass.";
    case "signedLimitPriceProtection":
      return "Signed limit-price protection is not verified for this route.";
    case "boundedOnchainFee":
      return "The on-chain fee could not be read and checked against the supported fee limit.";
    case "makerRefundAndRecovery":
      return "Order cancellation and recovery are not verified for this route.";
    default:
      return "This trading route has not passed all required safety checks.";
  }
}

export function classifyOrderbookObservation(input: {
  querySucceeded: boolean;
  eligibleOrderCount: number;
}): "unavailable" | "empty" | "resting_orders" {
  if (!input.querySucceeded) return "unavailable";
  return input.eligibleOrderCount > 0 ? "resting_orders" : "empty";
}
