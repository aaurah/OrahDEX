/** Exact, bounded values for provider routing. Never infer a chain from a ticker. */
export function atomicAmount(value: unknown): bigint {
  if (typeof value !== "string" || value.length > 78 || !/^[1-9]\d*$/.test(value)) {
    throw new Error("Amount must be a positive atomic integer string");
  }
  const amount = BigInt(value);
  if (amount >= 2n ** 256n) throw new Error("Amount exceeds supported precision");
  return amount;
}

export function decimalAmountToAtomic(value: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30 || value.length > 110) {
    throw new Error("Unsupported amount precision");
  }
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!match || (match[2]?.length ?? 0) > decimals) {
    throw new Error("Use an exact decimal string within the asset precision");
  }
  const raw = BigInt(match[1]) * 10n ** BigInt(decimals)
    + BigInt((match[2] ?? "").padEnd(decimals, "0") || "0");
  atomicAmount(raw.toString());
  return raw.toString();
}

export function assetChainRef(assetId: string): string {
  const separator = assetId.indexOf("/");
  if (separator < 1 || separator === assetId.length - 1 || assetId.length > 220) {
    throw new Error("An exact chain-qualified asset ID is required");
  }
  return assetId.slice(0, separator);
}

export function exactChainId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error("An explicit positive chain ID is required");
  }
  return value;
}

export function slippageBasisPoints(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 500) {
    throw new Error("Slippage must be an integer from 0 to 500 basis points");
  }
  return value;
}

export interface RouteAssetIdentity {
  chainId: number;
  address: string;
  decimals: number;
}

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const ZERO = /^0x0{40}$/i;

/** Validate provider-reported terms, not the semantics of opaque router calldata.
 * A successful result alone MUST NOT enable an unaudited execution adapter. */
export function validateEvmQuoteTerms(raw: any, expected: {
  from: RouteAssetIdentity;
  to: RouteAssetIdentity;
  amountAtomic: string;
  sender: string;
  recipient: string;
  slippageBps: number;
}): void {
  atomicAmount(expected.amountAtomic);
  slippageBasisPoints(expected.slippageBps);
  if (![expected.sender, expected.recipient].every(a => ADDRESS.test(a) && !ZERO.test(a))) {
    throw new Error("Sender and recipient must be valid nonzero EVM addresses");
  }
  const action = raw?.action;
  const estimate = raw?.estimate;
  if (!action || !estimate) throw new Error("Provider omitted verifiable quote terms");
  const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
  for (const [token, expectedToken] of [[action.fromToken, expected.from], [action.toToken, expected.to]] as const) {
    if (!token || exactChainId(token.chainId) !== exactChainId(expectedToken.chainId)
      || !same(token.address, expectedToken.address) || token.decimals !== expectedToken.decimals) {
      throw new Error("Provider quote asset identity does not match the selected chain and token");
    }
  }
  if (!same(action.fromAddress, expected.sender) || !same(action.toAddress, expected.recipient)) {
    throw new Error("Provider quote is not bound to the selected sender and recipient");
  }
  if (action.fromAmount !== expected.amountAtomic || estimate.fromAmount !== expected.amountAtomic) {
    throw new Error("Provider changed the exact input amount");
  }
  const output = atomicAmount(estimate.toAmount);
  const minimum = atomicAmount(estimate.toAmountMin);
  // Round UP so the provider cannot weaken even one atomic unit of protection.
  const floor = (output * BigInt(10_000 - expected.slippageBps) + 9_999n) / 10_000n;
  if (minimum > output || minimum < floor) throw new Error("Provider minimum output violates slippage protection");
  const tx = raw.transactionRequest;
  if (!tx || exactChainId(tx.chainId) !== expected.from.chainId
    || !same(tx.from, expected.sender) || !ADDRESS.test(tx.to) || ZERO.test(tx.to)
    || typeof tx.data !== "string" || !/^0x(?:[0-9a-f]{2}){4,}$/i.test(tx.data)) {
    throw new Error("Provider omitted a valid sender-bound transaction on the selected chain");
  }
  if (typeof tx.value !== "string" || !/^(0|[1-9]\d*|0x[0-9a-f]+)$/i.test(tx.value)) {
    throw new Error("Provider transaction value is invalid");
  }
  const value = BigInt(tx.value);
  const expectedValue = ZERO.test(expected.from.address) ? BigInt(expected.amountAtomic) : 0n;
  if (value !== expectedValue) {
    throw new Error("Provider transaction value differs from the authorized input; additional native fees are not verified");
  }
}
