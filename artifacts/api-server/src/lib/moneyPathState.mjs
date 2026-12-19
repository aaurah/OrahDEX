/**
 * moneyPathState.mjs — single source of truth for hard-stopped money
 * paths (re-audit 14 F-8). Watchers/engines import these constants and
 * the operator-gates panel reads the same values, so the panel cannot
 * keep reporting "paused" after a re-enable that flips a constant here.
 * Flipping any of these requires the operator gates to close first.
 */
import { unverifiedMoneyPathStatus } from "./unverifiedMoneyPaths.mjs";

export const BSV_DEPOSIT_WATCHER_ACTIVE = false;
export const BSV_MEMPOOL_WATCHER_ACTIVE = false;
export const EVM_DEPOSIT_WATCHER_ACTIVE = false;
export const FUTURES_SETTLEMENT_ACTIVE = false;

export function moneyPathStates() {
  return [
    {
      id: "bsv-watchers",
      label: "BSV deposit watchers",
      state: BSV_DEPOSIT_WATCHER_ACTIVE || BSV_MEMPOOL_WATCHER_ACTIVE ? "ACTIVE" : "paused",
    },
    {
      id: "evm-watcher",
      label: "EVM deposit watcher",
      state: EVM_DEPOSIT_WATCHER_ACTIVE ? "ACTIVE" : "paused",
    },
    {
      id: "futures-staking-lp-p2p",
      label: "Futures / staking / LP / P2P gates",
      state: "hard-disabled",
    },
    {
      id: "reaudit15-a1-unverified-paths",
      label: "Creator/liquidity-add/options/prediction/CopyVault mutations",
      state: unverifiedMoneyPathStatus().hardDisabled ? "hard-disabled" : "ACTIVE",
    },
    {
      id: "funding-profit-engines",
      label: "Funding / profit engines",
      state: FUTURES_SETTLEMENT_ACTIVE ? "ACTIVE" : "off",
    },
  ];
}
