/**
 * providerSwapIdentity.mjs — pure guards for re-audit High 1-5.
 * One wallet identity, exact chain/contract identity, executable-quote
 * validity. No I/O, no signing.
 */

export const EXECUTABLE_PROVIDER_VENUES = new Set(["simpleswap", "changenow", "changelly"]);

export function normalizeEvmAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

/**
 * Resolve the single wallet identity from every source that claims one
 * (wagmi, persisted store, page prop). Distinct valid addresses are a
 * conflict: address is null so balances, ownership and funding all fail
 * closed until the sources agree again (stale A + live B must never
 * show A's order as fundable by B).
 */
export function resolveWalletIdentity(sources) {
  const seen = new Map();
  for (const [name, value] of Object.entries(sources ?? {})) {
    const normalized = normalizeEvmAddress(value);
    if (normalized) seen.set(normalized, [...(seen.get(normalized) ?? []), name]);
  }
  if (seen.size === 0) return { address: null, conflict: false, addresses: [] };
  if (seen.size > 1) return { address: null, conflict: true, addresses: [...seen.keys()] };
  return { address: [...seen.keys()][0], conflict: false, addresses: [...seen.keys()] };
}

export function senderMatchesOwner(sender, owner) {
  const s = normalizeEvmAddress(sender);
  const o = normalizeEvmAddress(owner);
  return s !== null && o !== null && s === o;
}

function positiveOutput(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0;
}

/**
 * Quote validity is separate from executability. While provider
 * execution is gated the server correctly returns canExecute:false
 * on every comparison row; that quote is still a valid, reviewable
 * quote (fresh, positive output, known venue) — it just cannot
 * create an exchange. Stale/expired estimates and the retired
 * LetsExchange venue are never valid. `executable` additionally
 * requires canExecute===true on an executable venue, and creation
 * still requires the server readiness gate on top of that.
 */
export const QUOTE_PROVIDER_VENUES = new Set([
  "simpleswap", "changenow", "changelly", "stealthex", "swapzone",
]);

function quoteExecutable(q) {
  return q?.canExecute === true
    && EXECUTABLE_PROVIDER_VENUES.has(String(q?.venue).toLowerCase());
}

export function evaluateQuoteValidity(estimate, { selectedVenue = null, nowMs = Date.now() } = {}) {
  const invalid = reason => ({ valid: false, executable: false, reason, activeQuote: null });
  if (!estimate || typeof estimate !== "object") return invalid("no-estimate");
  if (estimate.stale === true) return invalid("stale-estimate");
  const expiresAt = estimate.rate_id_expired_at ? Number(estimate.rate_id_expired_at) * 1000 : null;
  if (expiresAt !== null && Number.isFinite(expiresAt) && expiresAt <= nowMs) {
    return invalid("quote-expired");
  }
  const quotes = Array.isArray(estimate.venue_quotes) ? estimate.venue_quotes : [];
  if (quotes.length > 0) {
    const quotable = quotes.filter(q =>
      q && QUOTE_PROVIDER_VENUES.has(String(q.venue).toLowerCase())
      && positiveOutput(q.output));
    if (selectedVenue) {
      // No silent venue substitution when the chosen venue stops
      // quoting on refresh.
      const chosen = quotable.find(q => q.venue === selectedVenue) ?? null;
      return chosen
        ? { valid: true, executable: quoteExecutable(chosen), reason: quoteExecutable(chosen) ? "executable-quote" : "quote-only", activeQuote: chosen }
        : invalid("selected-venue-not-quoted");
    }
    const best = [...quotable].sort((a, b) => Number(b.output) - Number(a.output))[0] ?? null;
    return best
      ? { valid: true, executable: quoteExecutable(best), reason: quoteExecutable(best) ? "executable-quote" : "quote-only", activeQuote: best }
      : invalid("no-quote");
  }
  // No comparison rows: the headline estimate itself must name a
  // known (non-retired) venue and a positive output.
  const venue = String(estimate.best_venue ?? "").toLowerCase();
  if (!QUOTE_PROVIDER_VENUES.has(venue)) return invalid("venue-not-quotable");
  if (selectedVenue && selectedVenue !== venue) return invalid("selected-venue-not-quoted");
  if (!positiveOutput(estimate.amount)) return invalid("no-positive-output");
  const executable = estimate.canExecute === true && EXECUTABLE_PROVIDER_VENUES.has(venue);
  return { valid: true, executable, reason: executable ? "executable-quote" : "quote-only", activeQuote: null };
}

function coinIdentityKey(coin) {
  return String(
    coin?.assetId
    ?? `${coin?.provider ?? coin?.tokenSource ?? ""}:${coin?.network ?? ""}:${coin?.providerTicker ?? coin?.symbol ?? ""}:${coin?.contractAddress ?? coin?.tokenAddress ?? ""}`,
  ).toLowerCase();
}

/**
 * Exact-chain preselection. A symbol alone never picks the first or
 * native-network row when several chains/contracts share it: the
 * caller must pass the network (header → panel), and ambiguity or a
 * missing exact match returns null instead of a wrong-chain quote.
 */
export function pickExactCoin(coins, symbol, network = null) {
  if (!symbol) return null;
  const sym = String(symbol).toUpperCase();
  let matches = (coins ?? []).filter(c => String(c?.symbol ?? "").toUpperCase() === sym);
  if (network) {
    const net = String(network).toUpperCase();
    matches = matches.filter(c => String(c?.network ?? "").toUpperCase() === net);
  }
  if (matches.length === 0) return null;
  const distinct = new Map(matches.map(c => [coinIdentityKey(c), c]));
  if (distinct.size !== 1) return null;
  return [...distinct.values()][0];
}

/**
 * Catalog balance by exact contract identity, never by symbol.
 * Native coins match the native balance row only; ERC-20 catalog
 * coins match only a balance row for the identical contract on the
 * selected chain (a fake same-symbol token can never inherit the
 * real token's Available/MAX). No contract identity → unavailable.
 */
export function catalogBalanceMatch(balances, coin, { chainId = null, nativeSymbol = null } = {}) {
  if (!coin || !Array.isArray(balances)) return null;
  const contract = normalizeEvmAddress(coin.contractAddress ?? coin.tokenAddress ?? null);
  const isZero = contract === "0x0000000000000000000000000000000000000000";
  if (contract && !isZero) {
    return balances.find(b =>
      normalizeEvmAddress(b?.contractAddress) === contract
      && (chainId === null || b?.chainId === undefined || b?.chainId === chainId)) ?? null;
  }
  if (nativeSymbol && String(coin.symbol ?? "").toUpperCase() === String(nativeSymbol).toUpperCase()) {
    return balances.find(b => b?.isNative === true
      && String(b?.symbol ?? "").toUpperCase() === String(nativeSymbol).toUpperCase()) ?? null;
  }
  return null;
}
