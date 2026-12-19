import { adminFetch } from "@/lib/adminFetch";
import { useQuery } from "@tanstack/react-query";
import { ShieldAlert, RefreshCw, CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import { cn } from "@/lib/utils";

type Gate = {
  id: string;
  label: string;
  status: string;
  detail: string;
  duplicates?: Record<string, number | null>;
  reserved?: { identity: string; rows: number | null; status: string }[];
};

type Payload = {
  verdictLabel: string;
  generatedAt: string;
  gates: Gate[];
  moneyPaths: { id: string; label: string; state: string }[];
  findings: { id: string; severity: string; status: string; label: string }[];
  tableCounts: Record<string, number | null>;
};

function StatusPill({ status }: { status: string }) {
  const bad = ["unevidenced", "action-required", "inventory-required", "open"].includes(status);
  const ok = status === "no-duplicates-observed";
  return (
    <span className={cn(
      "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border",
      bad ? "text-red-400 border-red-400/30 bg-red-400/10"
        : ok ? "text-amber-400 border-amber-400/30 bg-amber-400/10"
        : "text-muted-foreground border-border bg-white/5",
    )}>
      {bad ? <CircleAlert className="w-3.5 h-3.5" /> : ok ? <CircleCheck className="w-3.5 h-3.5" /> : <CircleDashed className="w-3.5 h-3.5" />}
      {status.replace(/-/g, " ")}
    </span>
  );
}

export function AdminOperatorGates() {
  const { data, isLoading, error, refetch, isFetching } = useQuery<Payload>({
    queryKey: ["admin-operator-gates"],
    queryFn: () => adminFetch(`/api/admin/operator-gates`).then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }),
  });

  return (
    <div className="p-6 space-y-6 max-w-5xl">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <ShieldAlert className="w-6 h-6 text-red-400" /> Operator Gates
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Re-audit 12/13 operator closure status. Read-only aggregates only — no secrets are shown or accepted here.
          </p>
        </div>
        <button
          onClick={() => refetch()}
          className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-border text-sm hover:bg-white/5"
        >
          <RefreshCw className={cn("w-4 h-4", isFetching && "animate-spin")} /> Refresh
        </button>
      </div>

      {isLoading && <p className="text-sm text-muted-foreground">Loading operator gates…</p>}
      {error && (
        <div className="bg-card border border-red-400/30 rounded-2xl p-5 text-sm text-red-400">
          Could not load operator gates ({String((error as Error).message)}). Owner role is required.
        </div>
      )}

      {data && (
        <>
          <div className="bg-red-400/10 border border-red-400/30 rounded-2xl p-5">
            <p className="font-bold text-red-400">{data.verdictLabel}</p>
            <p className="text-xs text-muted-foreground mt-1">
              Generated {new Date(data.generatedAt).toLocaleString()}. Gates stay unevidenced until operator
              evidence (counts, quarantine, baselines, rotation dates) is recorded — code alone never closes them.
            </p>
          </div>

          <section className="space-y-3">
            <h2 className="font-semibold">Operator gates</h2>
            {data.gates.map((gate) => (
              <div key={gate.id} className="bg-card border border-border rounded-2xl p-5 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <p className="font-medium">{gate.label}</p>
                  <StatusPill status={gate.status} />
                </div>
                <p className="text-sm text-muted-foreground">{gate.detail}</p>
                {gate.duplicates && (
                  <div className="flex flex-wrap gap-2 text-xs font-mono">
                    {Object.entries(gate.duplicates).map(([k, v]) => (
                      <span key={k} className="px-2 py-1 rounded-lg bg-white/5 border border-border">
                        {k}: {v === null ? "unknown" : v}
                      </span>
                    ))}
                  </div>
                )}
                {gate.reserved && (
                  <div className="flex flex-wrap gap-2 text-xs font-mono">
                    {gate.reserved.map((r) => (
                      <span key={r.identity} className="px-2 py-1 rounded-lg bg-white/5 border border-border">
                        {r.identity}: {r.rows === null ? "unknown" : `${r.rows} row(s)`}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </section>

          <section className="grid md:grid-cols-2 gap-4">
            <div className="bg-card border border-border rounded-2xl p-5 space-y-3">
              <h2 className="font-semibold">Money paths</h2>
              {data.moneyPaths.map((m) => (
                <div key={m.id} className="flex items-center justify-between text-sm">
                  <span>{m.label}</span>
                  <StatusPill status={m.state} />
                </div>
              ))}
            </div>
            <div className="bg-card border border-border rounded-2xl p-5 space-y-3">
              <h2 className="font-semibold">Open findings</h2>
              {data.findings.map((f) => (
                <div key={f.id} className="text-sm">
                  <span className="font-mono font-semibold">{f.id}</span>{" "}
                  <span className="text-muted-foreground">({f.severity}, {f.status})</span>
                  <p className="text-muted-foreground">{f.label}</p>
                </div>
              ))}
              <h2 className="font-semibold pt-2">Table counts</h2>
              {Object.entries(data.tableCounts).map(([k, v]) => (
                <div key={k} className="flex items-center justify-between text-sm font-mono">
                  <span>{k}</span><span>{v === null ? "unknown" : v}</span>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
