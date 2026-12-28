import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";
import { fetchWalletOrderPage, orderWallets, ORDER_PAGE_SIZE, selectedPairFirst } from "@/lib/walletOrderPages";
import { getWalletReadProof, hasValidWalletReadProof, walletReadProofExpiresAt } from "@/lib/walletReadProof";
import { runWalletSignExclusive } from "@/lib/walletSignQueue";

/**
 * Wallet order pages with explicit sign-once authorisation.
 *
 * Page load / refresh / the 5-second poll NEVER sign: queries run only while
 * a previously signed in-memory read proof is still valid, and their query
 * functions pass allowSign:false. When no valid proof exists (fresh refresh,
 * proof expiry, declined sign) the hook reports `needsAuthorization` and the
 * UI offers one explicit "Sign once" button. A cancelled sign is remembered
 * for the session view and is never retried by the poll interval.
 */
export function useWalletOrderPages(addresses: (string | null | undefined)[], symbol: string) {
  const { address: connectedAddress } = useAccount();
  const { signMessageAsync } = useSignMessage();
  // This UI can only prove the currently connected EVM wallet. Never fall back
  // to querying a different alternate address without that wallet's signature.
  const wallets = orderWallets(addresses).filter(wallet =>
    /^0x[0-9a-f]{40}$/i.test(wallet) &&
    connectedAddress?.toLowerCase() === wallet.toLowerCase()
  );
  const wallet = wallets[0] ?? null;
  const walletKey = wallet?.toLowerCase() ?? null;
  const signForWallet = (message: string) =>
    runWalletSignExclusive(() => signMessageAsync({ message }));
  const key = ["orders", "wallet-pages", ...wallets, symbol];
  const scope = JSON.stringify(key);
  const [requestedScopes, setRequestedScopes] = useState(() => new Set<string>());
  // Bumped after an explicit sign so the gated queries enable and refetch.
  const [authorizedWallet, setAuthorizedWallet] = useState<string | null>(null);
  const [isAuthorizing, setIsAuthorizing] = useState(false);
  const [authorizationDeclined, setAuthorizationDeclined] = useState(false);
  const [, setAuthVersion] = useState(0);
  const authorizingRef = useRef(false);

  const hasProof = !!wallet && hasValidWalletReadProof(wallet, "orders");
  // Authorised only while the signed proof is actually valid. The
  // authorizedWallet state exists to re-render after an explicit sign and
  // to flip back to needsAuthorization when the proof expires (below).
  const authorized = hasProof && (authorizedWallet === null || authorizedWallet === walletKey);
  const needsAuthorization = !!wallet && !authorized;

  const head = useQuery({
    queryKey: [...key, "head"], enabled: wallets.length > 0 && authorized,
    queryFn: ({ signal }) =>
      fetchWalletOrderPage(wallets, symbol, 0, signal, signForWallet, { allowSign: false }),
    // Poll only while the signed proof is valid; on expiry the interval
    // stops instead of auto-signing, and the UI offers sign-once again.
    refetchInterval: () =>
      wallet && hasValidWalletReadProof(wallet, "orders") ? 5_000 : false,
    staleTime: 4_000, gcTime: 60_000,
    retry: false,
  });
  // Older history is fetched only when requested, not on every five-second tick.
  const older = useInfiniteQuery({
    queryKey: [...key, "older"],
    enabled: wallets.length > 0 && authorized && requestedScopes.has(scope),
    initialPageParam: ORDER_PAGE_SIZE,
    queryFn: ({ pageParam, signal }) =>
      fetchWalletOrderPage(wallets, symbol, pageParam, signal, signForWallet, { allowSign: false }),
    getNextPageParam: page => page.more ? page.offset + ORDER_PAGE_SIZE : undefined,
    staleTime: Infinity, gcTime: 60_000, refetchOnWindowFocus: false, refetchOnReconnect: false,
    retry: false,
  });
  // When the proof expires, stop polling and surface sign-once again
  // instead of auto-signing from the interval.
  useEffect(() => {
    if (!wallet || !authorized) return;
    const expiresAt = walletReadProofExpiresAt(wallet, "orders");
    if (!expiresAt) return;
    const ms = Math.max(0, (expiresAt - 10 - Math.floor(Date.now() / 1000)) * 1000);
    const timer = setTimeout(() => {
      setAuthorizedWallet(null);
      setAuthVersion(version => version + 1);
    }, ms);
    return () => clearTimeout(timer);
  }, [wallet, walletKey, authorized, authorizedWallet, head.data]);
  const pages = older.data?.pages ?? [];
  const orders = useMemo(() => selectedPairFirst([
    ...(head.data?.orders ?? []), ...(older.data?.pages ?? []).flatMap(page => page.orders),
  ], symbol), [head.data, older.data, symbol]);
  const last = pages.at(-1);

  /** Explicit user action: sign the orders read proof once, then load. */
  const authorizeOrders = async (): Promise<boolean> => {
    if (!wallet || authorizingRef.current) return false;
    if (hasValidWalletReadProof(wallet, "orders")) {
      setAuthorizedWallet(walletKey);
      setAuthorizationDeclined(false);
      await head.refetch();
      return true;
    }
    authorizingRef.current = true;
    setIsAuthorizing(true);
    try {
      await getWalletReadProof(wallet, "orders", signForWallet);
      setAuthorizedWallet(walletKey);
      setAuthorizationDeclined(false);
      await head.refetch();
      return true;
    } catch {
      // Declined/failed: stay gated, never auto-retry. The button remains
      // available for another explicit tap.
      setAuthorizationDeclined(true);
      return false;
    } finally {
      authorizingRef.current = false;
      setIsAuthorizing(false);
    }
  };

  return {
    orders, total: head.data?.total ?? 0, active: head.data?.active ?? 0,
    selected: head.data?.selected ?? 0, hasWallet: wallets.length > 0, hasData: !!head.data,
    hasMore: last?.more ?? head.data?.more ?? false,
    // A gated (disabled) query is not "loading" — the UI shows sign-once.
    isPending: head.isLoading,
    isError: (head.isError || older.isError) && !needsAuthorization,
    error: needsAuthorization ? null : (head.error ?? older.error),
    isFetchingMore: older.isFetching,
    needsAuthorization, isAuthorizing, authorizationDeclined, authorizeOrders,
    loadMore: async () => {
      // Explicit tap: if the proof expired, sign once first, then load.
      if (wallet && !hasValidWalletReadProof(wallet, "orders") && !(await authorizeOrders())) return;
      setRequestedScopes(previous => new Set(previous).add(scope));
      return older.fetchNextPage();
    },
    refetch: async () => {
      // Programmatic refetches (order placed/cancelled, poll recovery) never
      // sign. Without a valid proof the sign-once UI is the path back.
      if (wallet && !hasValidWalletReadProof(wallet, "orders")) {
        setAuthorizedWallet(null);
        return;
      }
      await head.refetch();
      if (older.data || older.isError) await older.refetch();
    },
  };
}
