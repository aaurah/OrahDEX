/**
 * Resolve provider token identities without silently substituting a different chain.
 * Market symbols are not unique asset identities: USDC@Base != USDC@Ethereum.
 */
export function normalizeProviderChain(
  input: string | undefined,
  aliases: Readonly<Record<string, { key: string; id?: number }>>,
): string | undefined {
  const raw = input?.trim().toLowerCase();
  if (!raw) return undefined;
  const byName = aliases[raw.toUpperCase()];
  if (byName) return byName.key;
  // Accept numeric IDs and CAIP-2 references supplied by wallet connectors.
  const numeric = raw.startsWith("eip155:") ? raw.slice(7) : raw;
  if (/^[1-9]\\d*$/.test(numeric)) {
    return Object.values(aliases).find((chain) => chain.id != null && String(chain.id) === numeric)?.key ?? raw;
  }
  return raw;
}

export function selectChainToken<T extends { chain: string }>(
  candidates: readonly T[] | undefined,
  exactChain?: string,
): T | null {
  if (!candidates?.length) return null;
  if (exactChain) return candidates.find((token) => token.chain === exactChain) ?? null;
  return candidates[0];
}
