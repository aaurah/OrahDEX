import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";
import { fetchWalletOrderPage, orderWallets, ORDER_PAGE_SIZE, selectedPairFirst } from "@/lib/walletOrderPages";

export function useWalletOrderPages(addresses: (string | null | undefined)[], symbol: string) {
  const { address: connectedAddress } = useAccount();
  const { signMessageAsync } = useSignMessage();
  // This UI can only prove the currently connected EVM wallet. Never fall back
  // to querying a different alternate address without that wallet's signature.
  const wallets = orderWallets(addresses).filter(wallet =>
    /^0x[0-9a-f]{40}$/i.test(wallet) &&
    connectedAddress?.toLowerCase() === wallet.toLowerCase()
  );
  const signForWallet = (message: string) => signMessageAsync({ message });
  const key = ["orders", "wallet-pages", ...wallets, symbol];
  const scope = JSON.stringify(key);
  const [requestedScopes, setRequestedScopes] = useState(() => new Set<string>());
  const head = useQuery({
    queryKey: [...key, "head"], enabled: wallets.length > 0,
    queryFn: ({ signal }) => fetchWalletOrderPage(wallets, symbol, 0, signal, signForWallet),
    refetchInterval: 5_000, staleTime: 4_000, gcTime: 60_000,
    retry: false,
  });
  // Older history is fetched only when requested, not on every five-second tick.
  const older = useInfiniteQuery({
    queryKey: [...key, "older"], enabled: wallets.length > 0 && requestedScopes.has(scope),
    initialPageParam: ORDER_PAGE_SIZE,
    queryFn: ({ pageParam, signal }) => fetchWalletOrderPage(wallets, symbol, pageParam, signal, signForWallet),
    getNextPageParam: page => page.more ? page.offset + ORDER_PAGE_SIZE : undefined,
    staleTime: Infinity, gcTime: 60_000, refetchOnWindowFocus: false, refetchOnReconnect: false,
    retry: false,
  });
  const pages = older.data?.pages ?? [];
  const orders = useMemo(() => selectedPairFirst([
    ...(head.data?.orders ?? []), ...(older.data?.pages ?? []).flatMap(page => page.orders),
  ], symbol), [head.data, older.data, symbol]);
  const last = pages.at(-1);
  return {
    orders, total: head.data?.total ?? 0, active: head.data?.active ?? 0,
    selected: head.data?.selected ?? 0, hasWallet: wallets.length > 0, hasData: !!head.data,
    hasMore: last?.more ?? head.data?.more ?? false,
    isPending: head.isPending, isError: head.isError || older.isError,
    error: head.error ?? older.error, isFetchingMore: older.isFetching,
    loadMore: () => {
      setRequestedScopes(previous => new Set(previous).add(scope));
      return older.fetchNextPage();
    },
    refetch: async () => {
      await head.refetch();
      if (older.data || older.isError) await older.refetch();
    },
  };
}
