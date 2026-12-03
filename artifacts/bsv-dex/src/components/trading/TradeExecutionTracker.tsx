import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { API_BASE } from "@/lib/api";
import { walletRequestAuthHeaders } from "@/lib/walletRequestAuth";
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
}: Props) {
  const { toast } = useToast();
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error" | "unsupported">("loading");
  const [snapshot, setSnapshot] = useState<ExecutionSnapshotView | null>(null);
  const [events, setEvents] = useState<ExecutionEventView[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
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
    setAccessToken(null);
    cursorRef.current = 0;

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

    async function poll() {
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
          const page = await readJson(response) as unknown as EventPage;
          if (!page.snapshot || !Array.isArray(page.events) || !Number.isSafeInteger(page.nextSequence)) {
            throw new Error("Execution response was incomplete.");
          }
          if (!active) return;
          setSnapshot(page.snapshot);
          setEvents((current) => {
            const bySequence = new Map(current.map((event) => [event.sequence, event]));
            for (const event of page.events) bySequence.set(event.sequence, event);
            return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
          });
          cursorRef.current = Math.max(cursorRef.current, page.nextSequence);
          hasMore = page.hasMore;
        }
        if (active) {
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
        if (active) timer = setTimeout(poll, 5_000);
      }
    }

    void poll();
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [open, accessToken, subjectType, subjectId]);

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
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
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
    />
  );
}
