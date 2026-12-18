export interface WalletReviewItem {
  label: string;
  value: string;
}

export interface WalletRequestReview {
  valid: boolean;
  title: string;
  risk: "low" | "medium" | "high";
  warning?: string;
  items: WalletReviewItem[];
}

export function walletRequestFingerprint(method: string, params: unknown[], chainId: string): string;
export function createWalletRequestReview(
  method: string,
  params: unknown[],
  expectedAccount: string,
  expectedChainId: string,
): WalletRequestReview;
