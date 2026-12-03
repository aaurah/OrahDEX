import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { useAccount, useSignMessage } from "wagmi";
import { API_BASE } from "@/lib/api";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";
import { currentExecutionEvidence, mergeExecutionHistory } from "@/lib/executionEventHistory";
import { rememberExecutionReference } from "@/lib/executionReferences";
import {
  ExecutionTransparencyDialog,
  type ExecutionEventView,
  type ExecutionSnapshotView,
} from "@/components/trading/ExecutionTransparencyDialog";

export type TradeExecutionSubjectType =
  | "order"
  | "bsv_intent"
  | "evm_to_bsv_swap"
  | "provider_swap";

interface Props {
  open: boolean;
  onOpenChange(open: boolean): void;
  subjectType: TradeExecutionSubjectType;
  subjectId: string;
  walletAddress: string;
  walletProvider?: string | null;
  walletNetwork?: string | null;
  onSettlementReconciled?(): void;
}

type EventPage = {
  snapshot: ExecutionSnapshotView;
  events: ExecutionEventView[];
  nextSequence: number;
  hasMore: boolean;
};

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body
      ? String((body as { error?: unknown }).error ?? "Request failed")
      : "Request failed";
    throw new Error(message);
  }
  return body as Record<string, unknown>;
}

function safeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "execution";
}

export function TradeExecutionTracker({
  open,
  onOpenChange,
  subjectType,
  subjectId,
  walletAddress,
  walletProvider,
  walletNetwork,
  onSettlementReconciled,
}: Props) {
  const { toast } = useToast();
  const { address: connectedAddress } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error" | "unsupported">("loading");
  const [snapshot, setSnapshot] = useState<ExecutionSnapshotView | null>(null);
  const [events, setEvents] = useState<ExecutionEventView[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [settlementSyncState, setSettlementSyncState] = useState<"idle" | "signing" | "syncing" | "success" | "error">("idle");
  const [settlementSyncMessage, setSettlementSyncMessage] = useState<string | null>(null);
  const [settlementRefreshKey, setSettlementRefreshKey] = useState(0);
  const cursorRef = useRef(0);

  useEffect(() => {
    if (!open) {
      setAccessToken(null);
      return;
    }
    let active = true;
    const controller = new AbortController();
    setLoadState("loading");
    setSnapshot(null);
    setEvents([]);
    setErrorMessage(null);
    setSettlementSyncState("idle");
    setSettlementSyncMessage(null);
    setAccessToken(null);
    cursorRef.current = 0;
    rememberExecutionReference({ subjectType, id: subjectId, walletAddress });

    if (!walletAddress || !["evm", "bsv", "bsv-test", "sol"].includes(walletNetwork ?? "")) {
      setLoadState("unsupported");
      setErrorMessage("Signed status access is not available for this wallet network. No transaction was sent.");
      return () => {
        active = false;
        controller.abort();
      };
    }

    async function authorize() {
      try {
        const path = `${API_BASE}/trade-execution/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}`;
        const authHeaders = await walletRequestAuthHeaders({
          address: walletAddress,
          network: walletNetwork ?? "",
          provider: walletProvider ?? undefined,
          resource: "trade-execution-events",
          method: "GET",
          resourceId: `${subjectType}/${subjectId}`,
        });
        const sessionResponse = await fetch(`${path}/session`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders },
          body: JSON.stringify({ walletAddress }),
          signal: controller.signal,
          cache: "no-store",
        });
        const session = await readJson(sessionResponse);
        if (active && typeof session.accessToken === "string") {
          setAccessToken(session.accessToken);
          setLoadState("ready");
        } else if (active) {
          throw new Error("Wallet access was not established.");
        }
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setLoadState("error");
        setErrorMessage(error instanceof Error
          ? error.message
          : "Wallet authorization could not be completed.");
      }
    }

    void authorize();
    return () => {
      active = false;
      controller.abort();
    };
  }, [open, subjectType, subjectId, walletAddress, walletProvider, walletNetwork, retryKey]);

  useEffect(() => {
    if (!open || !accessToken) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const controller = new AbortController();
    let needsAuthorization = false;
    let replayedEvents: ExecutionEventView[] = [];
    const balanceRefreshStages = new Map<string, string>();

    async function poll() {
      if (document.visibilityState === "hidden") {
        if (active) timer = setTimeout(poll, 15_000);
        return;
      }
      try {
        let hasMore = true;
        while (active && hasMore) {
          const query = new URLSearchParams({
            afterSequence: String(cursorRef.current),
            limit: "100",
          });
          const response = await fetch(
            `${API_BASE}/trade-execution/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}?${query}`,
            {
              headers: { Authorization: `Bearer ${accessToken}` },
              signal: controller.signal,
              cache: "no-store",
            },
          );
          if (response.status === 401) needsAuthorization = true;
          const page = await readJson(response) as unknown as EventPage;
          if (!page.snapshot || !Array.isArray(page.events) || !Number.isSafeInteger(page.nextSequence)) {
            throw new Error("Execution response was incomplete.");
          }
          if (!active) return;
          setSnapshot(page.snapshot);
          replayedEvents = mergeExecutionHistory(replayedEvents, page.events);
          setEvents((current) => mergeExecutionHistory(current, page.events));
          if (page.hasMore && page.nextSequence <= cursorRef.current) {
            throw new Error("Execution replay cursor did not advance.");
          }
          cursorRef.current = Math.max(cursorRef.current, page.nextSequence);
          hasMore = page.hasMore;
        }
        if (active) {
          const latestByHash = new Map<string, ExecutionEventView>();
          for (const event of currentExecutionEvidence(replayedEvents)) {
            if (event.source === "chain_receipt" && event.txHash) latestByHash.set(event.txHash, event);
          }
          for (const [hash, event] of latestByHash) {
            if (balanceRefreshStages.get(hash) === event.stage) continue;
            balanceRefreshStages.set(hash, event.stage);
            if (event.status === "verified" &&
                ["escrow_funded", "settlement_confirmed", "refund_confirmed"].includes(event.stage)) {
              // Ask existing wallet hooks to read actual balances. This does
              // not assert a verified balance-refreshed execution stage.
              window.dispatchEvent(new Event("orahdex:evm-balances-refresh"));
            }
          }
          setLoadState("ready");
          setErrorMessage(null);
        }
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setLoadState("error");
        setErrorMessage(error instanceof Error
          ? error.message
          : "Execution evidence could not be refreshed.");
      } finally {
        if (active && !needsAuthorization) timer = setTimeout(poll, 15_000);
      }
    }

    void poll();
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [open, accessToken, subjectType, subjectId, settlementRefreshKey]);

  const syncSettlement = useCallback(async () => {
    if (!accessToken || !snapshot || subjectType !== "order") return;
    if (walletNetwork !== "evm" || !connectedAddress ||
        connectedAddress.toLowerCase() !== walletAddress.toLowerCase()) {
      setSettlementSyncState("error");
      setSettlementSyncMessage("Connect the seller wallet used for this order before signing.");
      return;
    }
    setSettlementSyncState("signing");
    setSettlementSyncMessage("Review the wallet message: it authorizes record sync only and does not send a transaction.");
    try {
      const basePath = `${API_BASE}/trade-execution/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}`;
      const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" };
      const challenge = await readJson(await fetch(`${basePath}/settlement-sync/challenge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ chainId: 1 }),
        cache: "no-store",
      }));
      if (challenge.chainId !== 1 || challenge.orderId !== subjectId ||
          typeof challenge.nonce !== "string" || typeof challenge.message !== "string") {
        throw new Error("The server returned an invalid Ethereum settlement challenge.");
      }
      const signature = await signMessageAsync({ message: challenge.message });
      setSettlementSyncState("syncing");
      setSettlementSyncMessage("Checking the confirmed Ethereum receipt and escrow remainder. No transaction will be sent.");
      const syncResponse = await fetch(`${basePath}/settlement-sync`, {
        method: "POST",
        headers,
        body: JSON.stringify({ chainId: 1, nonce: challenge.nonce, signature }),
        cache: "no-store",
      });
      const result = await syncResponse.json().catch(() => ({})) as Record<string, unknown>;
      if ((!syncResponse.ok && result.reconciled !== true) || result.reconciled !== true) {
        const message = typeof result.error === "string" ? result.error : "The server did not confirm an order update.";
        throw new Error(message);
      }
      if (result.order != null && typeof result.order !== "object") {
        throw new Error("The server did not confirm an order update.");
      }
      const updatedOrder = result.order as Record<string, unknown> | undefined;
      setSettlementSyncState("success");
      setSettlementSyncMessage(updatedOrder
        ? `Order updated: ${String(updatedOrder.status)}; ${String(updatedOrder.remainingQuantity)} remains active.`
        : "Order updated. Refresh the order list to load the latest quantities.");
      setSettlementRefreshKey((value) => value + 1);
      onSettlementReconciled?.();
      toast({
        title: "Ethereum settlement synced",
        description: "Confirmed receipt state was recorded. No wallet transaction was sent.",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Settlement could not be verified.";
      setSettlementSyncState("error");
      setSettlementSyncMessage(message);
      toast({ title: "Settlement not synced", description: message, variant: "destructive" });
    }
  }, [accessToken, snapshot, subjectType, subjectId, walletNetwork, connectedAddress, walletAddress,
    signMessageAsync, onSettlementReconciled, toast]);

  const downloadReceipt = useCallback(async () => {
    if (!accessToken) return;
    try {
      const response = await fetch(
        `${API_BASE}/trade-execution/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}/receipt`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: "no-store",
        },
      );
      if (!response.ok) throw new Error("The sanitized receipt could not be downloaded.");
      const blob = await response.blob();
      const filename = `orahdex-${safeFilePart(subjectType)}-${safeFilePart(subjectId)}-receipt.json`;
      const file = new File([blob], filename, { type: "application/json" });
      if (typeof navigator.share === "function" &&
          typeof navigator.canShare === "function" &&
          navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: "OrahDEX execution receipt" });
        return;
      }
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = filename;
      anchor.rel = "noopener";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
    } catch (error) {
      toast({
        title: "Receipt unavailable",
        description: error instanceof Error ? error.message : "Use the order history to retry.",
        variant: "destructive",
      });
    }
  }, [accessToken, subjectType, subjectId, toast]);

  return (
    <ExecutionTransparencyDialog
      open={open}
      onOpenChange={onOpenChange}
      snapshot={snapshot}
      events={events}
      loadState={loadState}
      errorMessage={errorMessage}
      onDownloadReceipt={() => void downloadReceipt()}
      onRetry={() => setRetryKey((value) => value + 1)}
      settlementSyncAvailable={!!snapshot &&
        subjectType === "order" &&
        walletNetwork === "evm" &&
        snapshot.kind === "order" &&
        snapshot.chainId === 1 &&
        snapshot.custodyRoute === "Wallet-funded escrow order" &&
        ["processing", "settlement_pending"].includes(snapshot.status)}
      settlementSyncState={settlementSyncState}
      settlementSyncMessage={settlementSyncMessage}
      onSyncSettlement={() => void syncSettlement()}
    />
  );
}
