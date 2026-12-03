import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { useWalletStore } from "@/store/useWalletStore";
import { API_BASE } from "@/lib/api";
import { createPairNetworkQueue, createWalletOperationGuard, pairNetworkAttemptKey, parseProviderChainId, resolvePairNetwork, resolveSourceNetwork, verifyPairNetwork } from "@/lib/pairNetwork";

const queue = createPairNetworkQueue();
const activity = create<{ operations: number; switching: boolean }>(() => ({ operations: 0, switching: false }));
const operations = createWalletOperationGuard(count => activity.setState({ operations: count }));

/**
 * A signing lease survives component unmount until the original async finally
 * clears it. Leaving a page must not permit another network prompt mid-signature.
 */
export function useNetworkSensitiveState<T>(initial: T) {
  const [value, setValue] = useState(initial);
  const current = useRef(value);
  const lease = useRef(Symbol("trade-wallet-operation"));
  const update = useCallback((next: SetStateAction<T>) => {
    const resolved = typeof next === "function" ? (next as (previous: T) => T)(current.current) : next;
    current.current = resolved;
    operations.update(lease.current, Boolean(resolved));
    setValue(resolved);
  }, []);
  return [value, update] as const;
}

type Stage = "checking" | "manual" | "deferred" | "switching" | "verified" | "error";
type Eip1193EventProvider = {
  on?: (event: string, handler: (value: unknown) => void) => void;
  removeListener?: (event: string, handler: (value: unknown) => void) => void;
  request: (args: { method: string }) => Promise<unknown>;
};
export interface PairNetworkState {
  visible: boolean;
  blocked: boolean;
  stage: Stage;
  networkName: string;
  message: string;
  retry: () => void;
}

export function usePairNetworkSync(symbol: string, options: {
  enabled?: boolean;
  busy?: boolean;
  mode?: "source";
  sourceAsset?: { id?: string; chainRef?: string } | null;
} = {}): PairNetworkState {
  const { address, provider, network, chainId, pendingTxs } = useWalletStore();
  const { operations, switching } = activity();
  const mutations = useIsMutating();
  const queryClient = useQueryClient();
  const visible = options.enabled !== false && provider === "reown" && network === "evm" && !!address;
  const settlementMode = options.mode !== "source";
  const metadata = useQuery({
    queryKey: ["pair-network-settlement-metadata"],
    queryFn: async () => {
      const response = await fetch(`${API_BASE}/orders/evm-settlement/config`, { cache: "no-store" });
      if (!response.ok) throw new Error("Pair network metadata is unavailable.");
      return response.json() as Promise<unknown>;
    },
    enabled: visible && settlementMode,
    retry: false,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  const target = settlementMode ? resolvePairNetwork(symbol, metadata.data) : resolveSourceNetwork(options.sourceAsset);
  const key = `${options.mode ?? "orderbook"}:${address?.toLowerCase()}:${symbol.toUpperCase()}:${target?.chainId}:${target?.identity}`;
  const requestKey = pairNetworkAttemptKey(key, chainId);
  const [result, setResult] = useState({ key: "", stage: "checking" as Stage, message: "", name: "" });
  const [observedChainId, setObservedChainId] = useState<number | null>(chainId);
  const [retryCount, setRetryCount] = useState(0);
  const [foreground, setForeground] = useState(() => document.visibilityState === "visible");
  const attempted = useRef("");
  const mounted = useRef(true);
  const current = useRef({ key, visible, blocked: false });
  const busy = !!options.busy || operations > 0 || mutations > 0 ||
    pendingTxs.some(transaction => transaction.status === "pending");
  current.current = { key, visible, blocked: busy };
  useEffect(() => {
    mounted.current = true;
    const update = () => setForeground(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => { mounted.current = false; document.removeEventListener("visibilitychange", update); };
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let connectedProvider: Eip1193EventProvider | null = null;
    const onChainChanged = (value: unknown) => {
      const nextChain = parseProviderChainId(value);
      if (!nextChain || !mounted.current) return;
      const wallet = useWalletStore.getState();
      if (wallet.provider !== "reown" || wallet.address?.toLowerCase() !== address?.toLowerCase()) return;
      setObservedChainId(nextChain);
      if (wallet.chainId !== nextChain) {
        wallet.switchChain(nextChain);
        void queryClient.invalidateQueries({
          predicate: query => query.queryKey.some(part => typeof part === "string" && /balance/i.test(part)),
        });
      }
    };
    void (async () => {
      try {
        const { getAccount } = await import("wagmi/actions");
        const { getAppKitWagmiConfig } = await import("@/lib/reown-appkit");
        const account = getAccount(getAppKitWagmiConfig());
        if (cancelled || !account.isConnected ||
            account.address?.toLowerCase() !== address?.toLowerCase()) return;
        const candidate = await account.connector?.getProvider();
        if (cancelled || !candidate || typeof candidate !== "object" ||
            typeof (candidate as { request?: unknown }).request !== "function") return;
        const typedProvider = candidate as Eip1193EventProvider;
        connectedProvider = typedProvider;
        const liveChain = parseProviderChainId(await typedProvider.request({ method: "eth_chainId" }));
        if (liveChain && !cancelled) onChainChanged(`0x${liveChain.toString(16)}`);
        typedProvider.on?.("chainChanged", onChainChanged);
      } catch {
        // Live chain events are a freshness path; the pre-sign verification remains authoritative.
      }
    })();
    return () => {
      cancelled = true;
      connectedProvider?.removeListener?.("chainChanged", onChainChanged);
    };
  }, [visible, address, queryClient]);

  useEffect(() => {
    if (!visible || !target || (settlementMode && (metadata.isError || metadata.isFetching)) || !foreground) return;
    if (busy || switching || queue.busy || attempted.current === requestKey) return;
    attempted.current = requestKey;
    const selectedAddress = address!;
    const selectedTarget = target;
    const isCurrent = () => {
      const wallet = useWalletStore.getState();
      return mounted.current && current.current.key === key && current.current.visible &&
        wallet.address?.toLowerCase() === selectedAddress.toLowerCase() &&
        wallet.provider === "reown" && wallet.network === "evm";
    };
    setResult({ key, stage: "switching", message: "Checking the connected wallet; approve a network change if requested.", name: "" });
    activity.setState({ switching: true });
    void queue.run(async () => {
      const [{ getAccount, switchChain }, { getAppKitWagmiConfig, saveReownChain }] = await Promise.all([
        import("wagmi/actions"), import("@/lib/reown-appkit"),
      ]);
      const config = getAppKitWagmiConfig();
      const chain = config.chains.find(chain => chain.id === selectedTarget.chainId);
      if (!chain) throw new Error("This pair's network is not supported by the connected Reown configuration.");
      const verifiedChain = await verifyPairNetwork({
        address: selectedAddress,
        chainId: selectedTarget.chainId,
        connection: () => {
          const account = getAccount(config);
          return { address: account.address, isConnected: account.isConnected, connectorId: account.connector?.uid };
        },
        provider: async () => {
          const connector = getAccount(config).connector;
          const active = await connector?.getProvider();
          if (!active || typeof (active as { request?: unknown }).request !== "function") {
            throw new Error("The selected wallet provider is unavailable. Reconnect Reown.");
          }
          return active as { request(args: { method: string }): Promise<unknown> };
        },
        switchChain: targetChain => switchChain(config, { chainId: targetChain }),
        blocked: () => current.current.blocked || queryClient.isMutating() > 0 || activity.getState().operations > 0 ||
          useWalletStore.getState().pendingTxs.some(transaction => transaction.status === "pending"),
        current: isCurrent,
      });
      if (!isCurrent()) return;
      const wallet = useWalletStore.getState();
      if (wallet.address?.toLowerCase() !== selectedAddress.toLowerCase() || wallet.provider !== "reown") return;
      setObservedChainId(verifiedChain);
      if (wallet.chainId !== selectedTarget.chainId) {
        wallet.switchChain(selectedTarget.chainId);
        void queryClient.invalidateQueries({
          predicate: query => query.queryKey.some(part => typeof part === "string" && /balance/i.test(part)),
        });
      }
      saveReownChain(selectedTarget.chainId);
      setResult({
        key, stage: "verified", name: chain.name,
        message: settlementMode
          ? "Wallet network verified. Switching networks does not move or bridge funds."
          : "Source wallet network verified. The destination network is unchanged. No assets were moved.",
      });
    }).catch(() => {
      // Provider error bodies can contain session details; never log or display them.
      if (isCurrent()) setResult({
        key, stage: "error", name: "",
        message: "Network change was declined or could not be verified. Check the selected Reown account and retry when ready. Trading remains blocked.",
      });
    }).finally(() => activity.setState({ switching: false }));
  }, [visible, key, requestKey, address, target?.chainId, metadata.isError, metadata.isFetching, busy, switching, foreground, retryCount, queryClient]);

  const retry = useCallback(() => {
    if (queue.busy || activity.getState().switching) return;
    attempted.current = "";
    setRetryCount(count => count + 1);
    if (settlementMode && metadata.isError) void metadata.refetch();
  }, [metadata.isError, metadata.refetch, settlementMode]);
  if (!visible) return { visible, blocked: false, stage: "manual", networkName: "", message: "", retry };
  if (settlementMode && metadata.isError) return {
    visible, blocked: true, stage: "error", networkName: "",
    message: "Pair network metadata could not be checked. Retry before trading.", retry,
  };
  if (settlementMode && metadata.isPending) return {
    visible, blocked: true, stage: "checking", networkName: "", message: "Checking the pair's verified network…", retry,
  };
  if (!target) return {
    visible, blocked: switching, stage: switching ? "switching" : "manual", networkName: "",
    message: settlementMode
      ? "No verified single-network route for automatic switching. Select networks manually in Swap for cross-chain assets. Existing settlement restrictions still apply."
      : "Select a canonical EVM source asset for network switching. Other chains need their own wallet connection; the destination network is not changed.",
    retry,
  };
  const selectedResult = result.key === key;
  const verified = selectedResult && result.stage === "verified" &&
    observedChainId === target.chainId && chainId === target.chainId;
  const stage = verified ? "verified" : selectedResult && result.stage === "error" ? "error"
    : busy || !foreground ? "deferred" : selectedResult && result.stage === "switching" && switching ? "switching" : "checking";
  return {
    visible, blocked: !verified || switching, stage, networkName: selectedResult ? result.name : "",
    message: verified ? result.message : stage === "error" ? result.message
      : stage === "deferred" ? "Network selection paused until the pending wallet operation finishes and this page is active."
      : switching ? "Waiting for the wallet network request. No duplicate request will be sent."
      : "The wallet must match the pair's verified network before trading. Switch network to continue.",
    retry,
  };
}
