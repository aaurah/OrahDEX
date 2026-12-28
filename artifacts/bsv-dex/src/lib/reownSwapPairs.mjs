// Reown swap token identity helpers for the Exchange swap panel.
//
// Reown/AppKit's swap token list is a discovery list, not proof of
// authenticity and not a provider route. A token's identity is its
// chain + contract address; symbol/name/logo are display metadata only
// and can be copied by a fake token. Reown-sourced entries therefore
// stay quote/execution-ineligible until a verified provider route
// binds that exact chain+contract — the panel must never price them
// by symbol through the provider estimate endpoint.

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Parse a Reown token address: CAIP-10 `eip155:<chainId>:0x…` or bare. */
export function parseReownTokenAddress(raw, expectedChainId) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  const caip = value.match(/^eip155:([0-9]+):(0x[0-9a-fA-F]{40})$/);
  if (caip) {
    const chainId = Number(caip[1]);
    if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
    if (expectedChainId != null && chainId !== expectedChainId) return null;
    return { chainId, address: caip[2] };
  }
  if (EVM_ADDRESS.test(value)) {
    if (expectedChainId == null) return null;
    return { chainId: expectedChainId, address: value };
  }
  return null;
}

export function isValidTokenDecimals(decimals) {
  return Number.isInteger(decimals) && decimals >= 0 && decimals <= 36;
}

/** Canonical identity key: chain + contract. Never symbol-based. */
export function tokenIdentityKey(chainId, address) {
  const parsed = parseReownTokenAddress(address, chainId ?? undefined);
  if (!parsed) return null;
  return `eip155:${parsed.chainId}:${parsed.address.toLowerCase()}`;
}

/**
 * Merge Reown discovery tokens into the provider catalog without
 * collapsing distinct contracts. Same symbol/name on the same chain
 * with a different contract stays a separate, warned entry; an exact
 * chain+contract duplicate of an existing entry is dropped.
 */
export function mergeReownSwapCoins(base, reownCoins) {
  const merged = [...base];
  const identities = new Set(
    base.map((coin) => tokenIdentityKey(coin.chainId, coin.tokenAddress)).filter(Boolean),
  );
  for (const token of reownCoins ?? []) {
    const parsed = parseReownTokenAddress(token?.address, token?.chainId);
    if (!parsed || !isValidTokenDecimals(token.decimals)) continue;
    if (typeof token.symbol !== "string" || !token.symbol.trim()) continue;
    const identity = tokenIdentityKey(parsed.chainId, parsed.address);
    if (!identity || identities.has(identity)) continue;
    identities.add(identity);
    merged.push({
      symbol: token.symbol.trim().toUpperCase(),
      name: typeof token.name === "string" ? token.name.trim() : token.symbol.trim(),
      network: token.network ?? null,
      networkName: token.networkName ?? null,
      provider: undefined,
      providerTicker: undefined,
      image: token.logoUri ?? null,
      hasExtraId: false,
      minAmount: null,
      maxAmount: null,
      chainId: parsed.chainId,
      tokenAddress: parsed.address,
      tokenDecimals: token.decimals,
      tokenSource: "reown",
    });
  }
  return merged;
}

/** True when another entry shares symbol+chain but a different identity. */
export function hasSymbolCollision(coin, coins) {
  if (!coin) return false;
  const symbol = String(coin.symbol ?? "").toUpperCase();
  const network = String(coin.network ?? "").toUpperCase();
  return (coins ?? []).some((other) =>
    other !== coin &&
    String(other.symbol ?? "").toUpperCase() === symbol &&
    String(other.network ?? "").toUpperCase() === network &&
    tokenIdentityKey(other.chainId, other.tokenAddress) !==
      tokenIdentityKey(coin.chainId, coin.tokenAddress),
  );
}

export function coinSearchMatches(coin, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return true;
  const identity = tokenIdentityKey(coin?.chainId, coin?.tokenAddress) ?? "";
  return [
    coin?.symbol, coin?.name, coin?.network, coin?.networkName,
    coin?.tokenAddress, identity,
    coin?.chainId != null ? `eip155:${coin.chainId}` : "",
    coin?.tokenSource === "reown" ? "reown" : "provider",
  ].some((field) => String(field ?? "").toLowerCase().includes(q));
}

/** Picker exclusion is identity-based: same symbol, other chain stays. */
export function isSameCoinIdentity(a, b) {
  if (!a || !b) return false;
  const aIdentity = tokenIdentityKey(a.chainId, a.tokenAddress);
  const bIdentity = tokenIdentityKey(b.chainId, b.tokenAddress);
  if (aIdentity && bIdentity) return aIdentity === bIdentity;
  return a.symbol === b.symbol && a.network === b.network &&
    a.provider === b.provider && a.tokenSource === b.tokenSource;
}

/**
 * Quote eligibility. Provider-catalog coins may be quoted for
 * comparison (execution remains gated server-side). Reown-sourced
 * coins have no verified provider route binding their contract, so a
 * symbol quote would price a possibly different token: refuse.
 * A8 is not provider-listed on any source.
 */
export function swapQuoteEligibility(fromCoin, toCoin) {
  if (!fromCoin || !toCoin) return { quotable: false, reason: null };
  if (fromCoin.symbol === "A8" || toCoin.symbol === "A8") {
    return { quotable: false, reason: "No provider liquidity for A8 — use Trade tab A8/ETH" };
  }
  if (fromCoin.tokenSource === "reown" || toCoin.tokenSource === "reown") {
    return {
      quotable: false,
      reason: "Reown-listed token — no verified provider route for this contract yet, so no quote is shown. Symbol alone does not prove this is the real token.",
    };
  }
  return { quotable: true, reason: null };
}

export const REOWN_TOKEN_WARNING =
  "Reown list entry — unverified. Check the chain and contract address; a copied symbol/name does not make it the real token. Quotes and execution stay off until a verified route binds this exact contract.";
