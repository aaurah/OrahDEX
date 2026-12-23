export declare const ZORA_SWAP_ROUTING_ENABLED: boolean;
export declare const ZORA_SWAP_CHAIN_ID: number;
export declare const ZORA_TRADE_REFERRAL_ADDRESS: string;
export declare const ZORA_SWAP_MAX_SLIPPAGE_BPS: number;
export declare const ZORA_SWAP_MIN_SLIPPAGE_BPS: number;
export declare const ZORA_SWAP_MAX_DEADLINE_SECONDS: number;
export declare const ZORA_SWAP_MAX_AMOUNT_IN_WEI: bigint;
export declare const ZORA_SWAP_MAX_AMOUNT_IN_COIN: bigint;
export declare const ZORA_SWAP_ALLOWLIST: readonly string[];
export declare function encodeTradeReferralHookData(address?: string): string;
export declare function isAllowlistedZoraCoin(address: unknown): boolean;
export interface ZoraPoolKey {
  currency0: string;
  currency1: string;
  fee: number;
  tickSpacing: number;
  hooks: string;
}
export interface ZoraSwapIntent {
  chainId: number;
  coinAddress: string;
  direction: "buy" | "sell";
  recipient: string;
  poolKey: ZoraPoolKey;
  zeroForOne: boolean;
  amountSpecified: string;
  minAmountOut: string;
  slippageBps: number;
  deadline: number;
  hookData: string;
  tradeReferralAddress: string;
  nonCustodial: true;
  ledgerAsset: false;
  depositCrediting: false;
}
export declare function buildZoraSwapIntent(
  input: {
    chainId: number;
    coinAddress: string;
    direction: "buy" | "sell";
    amountIn: string | bigint;
    quotedAmountOut: string | bigint;
    slippageBps?: number;
    deadlineSeconds?: number;
    recipient: string;
    poolKey: ZoraPoolKey;
  },
  nowSeconds?: number,
): ZoraSwapIntent;
