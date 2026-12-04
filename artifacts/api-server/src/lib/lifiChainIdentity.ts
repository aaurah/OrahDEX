/**
 * Resolve provider token identities without silently substituting a different chain.
 * Market symbols are not unique asset identities: USDC@Base != USDC@Ethereum.
 */
export function normalizeProviderChain(
  input: string | undefined,
  aliases: Readonly<Record<string, { key: string }>>,
): string | undefined {
  const raw = input?.trim().toLowerCase();
  if (!raw) return undefined;
  return aliases[raw.toUpperCase()]?.key ?? raw;
}

export function selectChainToken<T extends { chain: string }>(
  candidates: readonly T[] | undefined,
  exactChain?: string,
): T | null {
  if (!candidates?.length) return null;
  if (exactChain) return candidates.find((token) => token.chain === exactChain) ?? null;
  return candidates[0];
}
