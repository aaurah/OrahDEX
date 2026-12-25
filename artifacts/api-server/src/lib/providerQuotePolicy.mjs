export function hasExactProviderNetworks(networkFrom, networkTo) {
  return typeof networkFrom === "string" && networkFrom.trim().length > 0 &&
    typeof networkTo === "string" && networkTo.trim().length > 0;
}

export function estimateVenueFeeUsd(inputAmount, inputUsdPrice, feeRatio) {
  if (
    !Number.isFinite(inputAmount) || inputAmount <= 0 ||
    !Number.isFinite(inputUsdPrice) || inputUsdPrice <= 0 ||
    !Number.isFinite(feeRatio) || feeRatio < 0
  ) return 0;
  return inputAmount * inputUsdPrice * feeRatio;
}
