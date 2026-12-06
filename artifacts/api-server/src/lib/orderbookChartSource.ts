import { getActiveEthereumOrderbookPairs } from "./ethereumOrderbookMarkets.js";
import { getEvmOrderbookEscrowConfig } from "./evmOrderbookEscrow.js";
import { fetchConfirmedTradeTicker } from "./executedCandleRanges.js";

let runtime: { expiresAt: number; available: boolean } | null = null;
let runtimeLoad: Promise<boolean> | null = null;

async function runtimeAvailable(): Promise<boolean> {
  if (runtime && runtime.expiresAt > Date.now()) return runtime.available;
  if (runtimeLoad) return runtimeLoad;
  runtimeLoad = getEvmOrderbookEscrowConfig()
    .then(config => config.available)
    .catch(() => false)
    .then(available => {
      runtime = { expiresAt: Date.now() + 5_000, available };
      return available;
    })
    .finally(() => { runtimeLoad = null; });
  return runtimeLoad;
}

/** No book midpoint or open limit order can select an execution chart price. */
export async function getOrderbookChartTicker(symbol: string) {
  if (process.env.EVM_ORDERBOOK_MATCHING_ENABLED !== "true" ||
      process.env.EVM_ORDERBOOK_ESCROW_ENABLED !== "true") return null;
  if (!await runtimeAvailable()) return null;
  const pairs = await getActiveEthereumOrderbookPairs();
  if (!pairs.includes(symbol)) return null;
  return fetchConfirmedTradeTicker(symbol);
}
