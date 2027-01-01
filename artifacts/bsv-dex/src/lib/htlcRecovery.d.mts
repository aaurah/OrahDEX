export declare const HTLC_REFUND_SELECTOR: string;
export interface HtlcRecoveryChain {
  name: string;
  nativeSymbol: string;
  explorerBase: string;
}
export declare const HTLC_RECOVERY_CHAINS: Readonly<Record<number, HtlcRecoveryChain>>;
export declare function htlcChainMeta(chainId: unknown): HtlcRecoveryChain | null;
export declare function htlcRefundSender(info: unknown): string | null;
export type HtlcRefundValidation =
  | { ok: true; sender: string; chainId: number; meta: HtlcRecoveryChain }
  | { ok: false; reason: string; message: string };
export declare function validateHtlcRefundInfo(info: unknown): HtlcRefundValidation;
export type HtlcRefundDecision =
  | { action: "block"; ok?: false; reason: string; message: string }
  | { action: "switch" | "send"; sender: string; chainId: number; meta: HtlcRecoveryChain };
export declare function htlcRefundSendDecision(args: {
  info: unknown;
  connectedAddress?: string | null;
  walletChainId?: number | null;
}): HtlcRefundDecision;
export declare function ensureHtlcRefundWallet(args: {
  provider: { request: (args: { method: string; params?: unknown }) => Promise<unknown> };
  info: unknown;
}): Promise<{ from: string; chainId: number; meta: HtlcRecoveryChain }>;
