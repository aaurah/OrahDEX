import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Circle, Loader2, RotateCcw, ShieldCheck } from "lucide-react";
import { adminFetch } from "@/lib/adminFetch";
import { useToast } from "@/hooks/use-toast";

type RolloutStatus = "not_started" | "verified" | "blocked";

interface RolloutGate {
  id: string;
  label: string;
  description: string;
  prerequisite: string | null;
  status: RolloutStatus;
  updatedAt: string | null;
  canVerify: boolean;
  canReset: boolean;
}

interface RolloutResponse {
  environment: "preview" | "production";
  gates: RolloutGate[];
  trackerOnly: true;
  changesTradingSettings: false;
}

const ROLLOUT_QUERY_KEY = ["admin-evm-orderbook-rollout"];

async function fetchRolloutTracker(): Promise<RolloutResponse> {
  const response = await adminFetch("/api/admin/security-vault/evm-orderbook-rollout");
  if (!response.ok) throw new Error("Could not load the rollout tracker.");
  return response.json();
}

async function updateRolloutGate(input: { gateId: string; status: RolloutStatus }) {
  const response = await adminFetch(
    `/api/admin/security-vault/evm-orderbook-rollout/gates/${encodeURIComponent(input.gateId)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: input.status }),
    },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "Could not update the rollout tracker.");
  return data as { gate: Pick<RolloutGate, "id" | "status" | "updatedAt"> };
}

function statusPresentation(status: RolloutStatus) {
  if (status === "verified") {
    return {
      label: "Verified",
      className: "border-green-500/30 bg-green-500/10 text-green-300",
      icon: <CheckCircle2 className="h-3.5 w-3.5" />,
    };
  }
  if (status === "blocked") {
    return {
      label: "Blocked",
      className: "border-amber-500/30 bg-amber-500/10 text-amber-200",
      icon: <AlertTriangle className="h-3.5 w-3.5" />,
    };
  }
  return {
    label: "Not started",
    className: "border-border bg-background/50 text-muted-foreground",
    icon: <Circle className="h-3.5 w-3.5" />,
  };
}

export function EvmOrderbookRolloutTracker() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const query = useQuery({
    queryKey: ROLLOUT_QUERY_KEY,
    queryFn: fetchRolloutTracker,
    staleTime: 5_000,
    refetchInterval: 30_000,
  });
  const mutation = useMutation({
    mutationFn: updateRolloutGate,
    onSuccess: async (result) => {
      queryClient.setQueryData<RolloutResponse>(ROLLOUT_QUERY_KEY, current => current
        ? {
            ...current,
            gates: current.gates.map(gate => gate.id === result.gate.id
              ? { ...gate, status: result.gate.status, updatedAt: result.gate.updatedAt }
              : gate),
          }
        : current);
      await queryClient.invalidateQueries({ queryKey: ROLLOUT_QUERY_KEY });
    },
    onError: (error) => {
      toast({
        title: "Tracker update failed",
        description: error instanceof Error ? error.message : "Could not update this gate.",
        variant: "destructive",
      });
    },
  });

  if (query.isPending) {
    return (
      <section className="rounded-2xl border border-border bg-card p-5" aria-label="A8/ETH rollout tracker">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading rollout tracker…
        </div>
      </section>
    );
  }

  if (query.isError || !query.data) {
    return (
      <section
        className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-5"
        aria-label="A8/ETH rollout tracker"
        data-testid="status-rollout-tracker-error"
      >
        <p className="flex items-center gap-2 text-sm text-amber-200">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {query.error instanceof Error ? query.error.message : "Rollout tracker is unavailable."}
        </p>
      </section>
    );
  }

  const verifiedCount = query.data.gates.filter(gate => gate.status === "verified").length;
  const progressPercent = query.data.gates.length
    ? (verifiedCount / query.data.gates.length) * 100
    : 0;

  return (
    <section
      className="overflow-hidden rounded-2xl border border-border bg-card"
      aria-label="A8/ETH rollout tracker"
      data-testid="card-evm-orderbook-rollout"
    >
      <div className="border-b border-border p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-bold">A8/ETH production rollout</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Manual checklist saved in this environment’s admin database.
              </p>
            </div>
          </div>
          <span
            className="rounded-full border border-border bg-background/50 px-2.5 py-1 text-xs font-semibold capitalize text-foreground"
            data-testid="text-rollout-environment"
          >
            {query.data.environment}
          </span>
        </div>

        <div className="mt-4">
          <div className="mb-1.5 flex items-center justify-between text-xs">
            <span className="text-muted-foreground" data-testid="text-rollout-progress">
              {verifiedCount} of {query.data.gates.length} gates verified
            </span>
            <span className="font-medium text-foreground">{Math.round(progressPercent)}%</span>
          </div>
          <div
            className="h-2 overflow-hidden rounded-full bg-background"
            role="progressbar"
            aria-label="Rollout gate completion"
            aria-valuemin={0}
            aria-valuemax={query.data.gates.length}
            aria-valuenow={verifiedCount}
          >
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>
      </div>

      <div className="divide-y divide-border">
        {query.data.gates.map((gate, index) => {
          const presentation = statusPresentation(gate.status);
          const isPending = mutation.isPending && mutation.variables?.gateId === gate.id;
          return (
            <article
              key={gate.id}
              className="grid gap-3 p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
              data-testid={`card-rollout-gate-${gate.id}`}
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold text-muted-foreground">{index + 1}.</span>
                  <h4 className="text-sm font-semibold text-foreground">{gate.label}</h4>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${presentation.className}`}
                    data-testid={`status-rollout-gate-${gate.id}`}
                  >
                    {presentation.icon}
                    {presentation.label}
                  </span>
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{gate.description}</p>
                {!gate.canVerify && gate.status !== "verified" && (
                  <p className="mt-1 text-[11px] text-amber-200">
                    Verify the previous gate first.
                  </p>
                )}
                {gate.updatedAt && (
                  <p
                    className="mt-1 text-[10px] text-muted-foreground/70"
                    data-testid={`text-rollout-updated-${gate.id}`}
                  >
                    Updated {new Date(gate.updatedAt).toLocaleString()}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5 sm:justify-end">
                <button
                  type="button"
                  onClick={() => mutation.mutate({ gateId: gate.id, status: "verified" })}
                  disabled={mutation.isPending || gate.status === "verified" || !gate.canVerify}
                  className="rounded-lg border border-green-500/30 bg-green-500/10 px-2.5 py-1.5 text-xs font-semibold text-green-200 transition-colors hover:bg-green-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                  data-testid={`button-rollout-verify-${gate.id}`}
                  title={!gate.canVerify ? "Verify the previous gate first" : undefined}
                >
                  {isPending ? <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" /> : null}
                  Mark verified
                </button>
                <button
                  type="button"
                  onClick={() => mutation.mutate({ gateId: gate.id, status: "blocked" })}
                  disabled={mutation.isPending || gate.status === "blocked" || !gate.canReset}
                  className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-xs font-semibold text-amber-200 transition-colors hover:bg-amber-500/15 disabled:cursor-not-allowed disabled:opacity-40"
                  data-testid={`button-rollout-block-${gate.id}`}
                  title={!gate.canReset ? "Reset later verified gates first" : undefined}
                >
                  Mark blocked
                </button>
                <button
                  type="button"
                  onClick={() => mutation.mutate({ gateId: gate.id, status: "not_started" })}
                  disabled={mutation.isPending || gate.status === "not_started" || !gate.canReset}
                  className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs font-semibold text-muted-foreground transition-colors hover:bg-background disabled:cursor-not-allowed disabled:opacity-40"
                  data-testid={`button-rollout-reset-${gate.id}`}
                  title={!gate.canReset ? "Reset later verified gates first" : undefined}
                >
                  <RotateCcw className="h-3 w-3" />
                  Reset
                </button>
              </div>
            </article>
          );
        })}
      </div>

      <div className="border-t border-border bg-background/40 p-4 text-xs leading-relaxed text-muted-foreground">
        This tracker only records your manual progress. It never changes trading settings, publishes the app, or sends transactions. Preview and production trackers are stored separately. Mark a gate verified only after checking its evidence.
      </div>
    </section>
  );
}
