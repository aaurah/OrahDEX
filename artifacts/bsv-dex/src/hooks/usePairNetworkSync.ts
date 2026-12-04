import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWalletStore } from "@/store/useWalletStore";
import { API_BASE } from "@/lib/api";
import { isDisconnectedPairNetworkSession, pairNetworkAttemptKey, parseProviderChainId, resolvePairNetwork, resolveSourceNetwork, safePairNetworkFailureMessage, verifyWalletSession } from "@/lib/pairNetwork";
import { isTradeEvmWalletId } from "@/lib/tradeEvmWallet";

export function useNetworkSensitiveState<T>(initial: T) {
  const [value, setValue] = useState(initial);
  return [value, setValue] as const;
}

type Stage = "checking" | "manual" | "deferred" | "verified" | "error" | "disconnected";
type Eip1193EventProvider = {
  on?: (event: string, handler: (value: unknown) => void) => void;
  removeListener?: (event: string, handler: (value: unknown) => void) => void;
  request: (args: { method: string }) => Promise<unknown>;
};
export interface PairNetworkState {
  visible: boolean;
  blocked: boolean;
  stage: Stage;
  pairSymbol: string;
  walletAddress: string;
  requiredNetworkName: string;
  connectedNetworkName: string;
  networkName: string;
  message: string;
  retry: () => void;
}

export function usePairNetworkSync(symbol: string, options: {
  enabled?: boolean;
  mode?: "source";
  sourceAsset?: { id?: string; chainRef?: string } | null;
} = {}): PairNetworkState {
  const { address, provider, network, chainId } = useWalletStore();
  const queryClient = useQueryClient();
  const pairSymbol = symbol.trim().toUpperCase();
  const directProviderSelected = isTradeEvmWalletId(provider);
  const reownSelected = provider === "reown";
  const visible = options.enabled !== false && (directProviderSelected || reownSelected) &&
    network === "evm" && !!address;
  const directVisible = visible && directProviderSelected;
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
  const [result, setResult] = useState({
    key: "",
    stage: "checking" as Stage,
    message: "",
    requiredNetworkName: "",
    connectedNetworkName: "",
  });
  const [observedChainId, setObservedChainId] = useState<number | null>(chainId);
  const [retryCount, setRetryCount] = useState(0);
  const [foreground, setForeground] = useState(() => document.visibilityState === "visible");
  const attempted = useRef("");
  const mounted = useRef(true);
  const lastTradeWalletSession = useRef<{ pairSymbol: string; walletAddress: string; key: string } | null>(null);
  const current = useRef({ key, visible });
  current.current = { key, visible };
  useEffect(() => {
    mounted.current = true;
    let wasForeground = document.visibilityState === "visible";
    const update = () => {
      const isForeground = document.visibilityState === "visible";
      if (isForeground && !wasForeground) {
        // Wallet apps often return to the browser with a refreshed session but
        // unchanged address/chain values. Re-run the read-only check on resume.
        attempted.current = "";
        setRetryCount(count => count + 1);
      }
      wasForeground = isForeground;
      setForeground(isForeground);
    };
    document.addEventListener("visibilitychange", update);
    return () => { mounted.current = false; document.removeEventListener("visibilitychange", update); };
  }, []);

  useEffect(() => {
    if (directVisible && address) lastTradeWalletSession.current = { pairSymbol, walletAddress: address, key };
  }, [directVisible, address, pairSymbol, key]);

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
    const onAccountsChanged = () => {
      if (!mounted.current) return;
      attempted.current = "";
      setRetryCount(count => count + 1);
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
        typedProvider.on?.("accountsChanged", onAccountsChanged);
      } catch {
        // Live chain events are a freshness path; the pre-sign verification remains authoritative.
      }
    })();
    return () => {
      cancelled = true;
      connectedProvider?.removeListener?.("chainChanged", onChainChanged);
      connectedProvider?.removeListener?.("accountsChanged", onAccountsChanged);
    };
  }, [visible, address, queryClient]);

  useEffect(() => {
    if (!visible || !target || (settlementMode && (metadata.isError || metadata.isFetching)) || !foreground) return;
    if (attempted.current === requestKey) return;
    attempted.current = requestKey;
    const selectedAddress = address!;
    const selectedTarget = target;
    const isCurrent = () => {
      const wallet = useWalletStore.getState();
      return mounted.current && current.current.key === key && current.current.visible &&
        wallet.address?.toLowerCase() === selectedAddress.toLowerCase() &&
        wallet.provider === "reown" && wallet.network === "evm";
    };
    setResult({
      key,
      stage: "checking",
      message: "Checking the selected wallet session without requesting a network change.",
      requiredNetworkName: "",
      connectedNetworkName: "",
    });
    void (async () => {
      const [{ getAccount }, { getAppKitWagmiConfig }] = await Promise.all([
        import("wagmi/actions"), import("@/lib/reown-appkit"),
      ]);
      const config = getAppKitWagmiConfig();
      const chain = config.chains.find(chain => chain.id === selectedTarget.chainId);
      const chainName = chain?.name ?? `chain ${selectedTarget.chainId}`;
      const verifiedChain = await verifyWalletSession({
        address: selectedAddress,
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
        current: isCurrent,
      });
      if (!isCurrent()) return;
      const wallet = useWalletStore.getState();
      if (wallet.address?.toLowerCase() !== selectedAddress.toLowerCase() || wallet.provider !== "reown") return;
      setObservedChainId(verifiedChain);
      if (wallet.chainId !== verifiedChain) {
        // Synchronize the app's display state to the live wallet; this does not
        // issue a provider request or change the wallet's network.
        wallet.switchChain(verifiedChain);
        void queryClient.invalidateQueries({
          predicate: query => query.queryKey.some(part => typeof part === "string" && /balance/i.test(part)),
        });
      }
      const connectedNetworkName = config.chains.find(item => item.id === verifiedChain)?.name ?? `chain ${verifiedChain}`;
      if (verifiedChain !== selectedTarget.chainId) {
        setResult({
          key,
          stage: "manual",
          requiredNetworkName: chainName,
          connectedNetworkName,
          message: `This pair requires ${chainName}, but the connected wallet session is on ${connectedNetworkName}. OrahDEX did not request a network change. Select a wallet session already on the required network; trading remains blocked.`,
        });
        return;
      }
      setResult({
        key,
        stage: "verified",
        requiredNetworkName: chainName,
        connectedNetworkName,
        message: settlementMode
          ? `The connected wallet session is verified for ${symbol.toUpperCase()} on ${chainName}. OrahDEX did not request a network change.`
          : `The connected wallet session is verified on ${chainName}. The destination network remains separate; OrahDEX did not request a network change.`,
      });
    })().catch((error: unknown) => {
      // Map known failures to safe guidance; never log or display raw provider details.
      if (isCurrent()) setResult({
        key,
        stage: "error",
        message: safePairNetworkFailureMessage(error),
        requiredNetworkName: "",
        connectedNetworkName: "",
      });
    });
  }, [visible, key, requestKey, address, target?.chainId, metadata.isError, metadata.isFetching, foreground, retryCount, queryClient, symbol]);

  const retry = useCallback(() => {
    attempted.current = "";
    setRetryCount(count => count + 1);
    if (settlementMode && metadata.isError) void metadata.refetch();
  }, [metadata.isError, metadata.refetch, settlementMode]);
  if (!visible) {
    const previous = lastReownSession.current;
    const disconnected = isDisconnectedPairNetworkSession({
      enabled: options.enabled !== false,
      pairSymbol,
      previous,
      walletAddress: address,
      provider,
    });
    if (disconnected && previous) {
      const sameAttempt = result.key === previous.key;
      return {
        visible: true,
        blocked: true,
        stage: "disconnected",
        pairSymbol,
        walletAddress: previous.walletAddress,
        requiredNetworkName: sameAttempt ? result.requiredNetworkName : "",
        connectedNetworkName: sameAttempt ? result.connectedNetworkName : "",
        networkName: sameAttempt ? result.requiredNetworkName : "",
        message: "The Reown wallet disconnected while checking this pair. Reconnect the wallet to verify its network; trading remains blocked.",
        retry,
      };
    }
    return {
      visible, blocked: false, stage: "manual", pairSymbol, walletAddress: "",
      requiredNetworkName: "", connectedNetworkName: "", networkName: "", message: "", retry,
    };
  }
  if (settlementMode && metadata.isError) return {
    visible, blocked: true, stage: "error", pairSymbol, walletAddress: address ?? "",
    requiredNetworkName: "", connectedNetworkName: "", networkName: "",
    message: "Pair network metadata could not be checked. Retry before trading.", retry,
  };
  if (settlementMode && metadata.isPending) return {
    visible, blocked: true, stage: "checking", pairSymbol, walletAddress: address ?? "",
    requiredNetworkName: "", connectedNetworkName: "", networkName: "",
    message: "Checking the pair's verified network…", retry,
  };
  if (!target) return {
    visible, blocked: false, stage: "manual", pairSymbol, walletAddress: address ?? "",
    requiredNetworkName: "", connectedNetworkName: "", networkName: "",
    message: settlementMode
      ? "No verified EVM escrow route is registered for this pair. No network switch was made; other chain and provider routes remain separate."
      : "Select a canonical EVM source asset. Other chains need their own wallet connection; OrahDEX will not change the active network.",
    retry,
  };
  const selectedResult = result.key === key;
  const verified = selectedResult && result.stage === "verified" &&
    observedChainId === target.chainId && chainId === target.chainId;
  const stage = verified ? "verified"
    : selectedResult && result.stage === "manual" ? "manual"
      : selectedResult && result.stage === "error" ? "error"
        : !foreground ? "deferred" : "checking";
  const requiredNetworkName = selectedResult ? result.requiredNetworkName : "";
  const connectedNetworkName = selectedResult ? result.connectedNetworkName : "";
  return {
    visible,
    blocked: !verified,
    stage,
    pairSymbol,
    walletAddress: address ?? "",
    requiredNetworkName,
    connectedNetworkName,
    networkName: requiredNetworkName,
    message: verified || stage === "manual" || stage === "error"
      ? result.message
      : stage === "deferred"
        ? "Wallet verification will resume when this page is active."
        : "Checking the selected wallet session; no network change will be requested.",
    retry,
  };
}
