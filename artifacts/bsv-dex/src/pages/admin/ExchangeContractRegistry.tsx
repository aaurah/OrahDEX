import { adminFetch } from "@/lib/adminFetch";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { WalletOrderbookDeployment } from "./WalletOrderbookDeployment";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";

type VerificationStatus =
  | "interface_verified"
  | "code_present"
  | "needs_verification"
  | "manifest_only"
  | "not_deployed"
  | "not_configured"
  | "verification_failed"
  | "mismatch"
  | "manual_review_required";

type Ecosystem = "EVM" | "BSV" | "BTC" | "SOL" | "TRON" | "XRP";

interface ExchangeContractRecord {
  id: string;
  network: string;
  ecosystem: Ecosystem;
  chainId: number | null;
  product: string;
  contractType: string;
  label: string;
  address: string | null;
  deployer: string | null;
  owner: string | null;
  relayer: string | null;
  feeRecipient: string | null;
  feeBps: number | null;
  deploymentTxHash: string | null;
  deploymentBlock: number | null;
  abiId: string | null;
  artifactRef: string | null;
  bytecodeHash: string | null;
  scriptHash: string | null;
  explorerUrl: string | null;
  verificationStatus: VerificationStatus;
  verificationDetails: string;
  lastVerifiedAt: string | null;
  notes: string;
  source: "repository_manifest" | "admin";
}

const STATUS_LABEL: Record<VerificationStatus, string> = {
  interface_verified: "Interface verified",
  code_present: "Code found",
  needs_verification: "Needs verification",
  manifest_only: "Manifest only",
  not_deployed: "Not deployed",
  not_configured: "Not configured",
  verification_failed: "Check failed",
  mismatch: "Metadata mismatch",
  manual_review_required: "Manual review",
};

function statusClass(status: VerificationStatus) {
  if (status === "interface_verified") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  if (status === "mismatch" || status === "verification_failed") return "border-red-500/30 bg-red-500/10 text-red-300";
  if (status === "not_deployed" || status === "not_configured") return "border-slate-500/30 bg-slate-500/10 text-slate-300";
  return "border-amber-500/30 bg-amber-500/10 text-amber-300";
}

function createRecord(): ExchangeContractRecord {
  return {
    id: `custom-${crypto.randomUUID()}`,
    network: "",
    ecosystem: "EVM",
    chainId: null,
    product: "",
    contractType: "other",
    label: "",
    address: null,
    deployer: null,
    owner: null,
    relayer: null,
    feeRecipient: null,
    feeBps: null,
    deploymentTxHash: null,
    deploymentBlock: null,
    abiId: null,
    artifactRef: null,
    bytecodeHash: null,
    scriptHash: null,
    explorerUrl: null,
    verificationStatus: "needs_verification",
    verificationDetails: "New entries are unverified until checked.",
    lastVerifiedAt: null,
    notes: "",
    source: "admin",
  };
}

function asNullableString(value: string) {
  return value.trim() || null;
}

function csvCell(value: unknown) {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

function downloadFile(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

function RecordEditor({
  record,
  onClose,
  onSave,
}: {
  record: ExchangeContractRecord;
  onClose: () => void;
  onSave: (record: ExchangeContractRecord) => void;
}) {
  const [draft, setDraft] = useState(record);
  const set = <K extends keyof ExchangeContractRecord>(key: K, value: ExchangeContractRecord[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const textField = (
    label: string,
    key: keyof ExchangeContractRecord,
    placeholder = "",
    multiline = false,
  ) => {
    const value = (draft[key] ?? "") as string;
    const controlClass = "w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary";
    return (
      <label className="block space-y-1.5">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        {multiline ? (
          <textarea
            value={value}
            placeholder={placeholder}
            rows={3}
            className={controlClass}
            onChange={(event) => set(key, event.target.value as ExchangeContractRecord[typeof key])}
          />
        ) : (
          <input
            value={value}
            placeholder={placeholder}
            className={controlClass}
            onChange={(event) => set(key, event.target.value as ExchangeContractRecord[typeof key])}
          />
        )}
      </label>
    );
  };

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm">
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div>
            <h3 className="font-semibold">{record.source === "admin" ? "Edit contract record" : "Edit inventory record"}</h3>
            <p className="mt-1 text-xs text-muted-foreground">Only public addresses and deployment metadata belong here.</p>
          </div>
          <button onClick={onClose} className="rounded-lg p-2 text-muted-foreground hover:bg-white/5 hover:text-foreground" aria-label="Close editor">
            <X size={17} />
          </button>
        </div>
        <div className="grid gap-4 overflow-y-auto p-5 md:grid-cols-2">
          {textField("Record label", "label", "Example: BNB orderbook escrow")}
          {textField("Product or feature", "product", "Example: A8/BNB P2P market")}
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Network</span>
            <input value={draft.network} onChange={(event) => set("network", event.target.value)} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Ecosystem</span>
              <select value={draft.ecosystem} onChange={(event) => set("ecosystem", event.target.value as Ecosystem)} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm">
                {["EVM", "BSV", "BTC", "SOL", "TRON", "XRP"].map((value) => <option key={value}>{value}</option>)}
              </select>
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">Chain ID</span>
              <input value={draft.chainId ?? ""} inputMode="numeric" onChange={(event) => set("chainId", event.target.value ? Number(event.target.value) : null)} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />
            </label>
          </div>
          {textField("Contract type", "contractType", "orderbook-escrow, htlc, token…")}
          {textField("Public contract / script address", "address", "Leave blank if unknown")}
          {textField("Deployer", "deployer", "Public address only")}
          {textField("Owner or administrator", "owner", "Public address only")}
          {textField("Relayer", "relayer", "Public address only")}
          {textField("Fee recipient", "feeRecipient", "Public address only")}
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Fee (basis points)</span>
            <input value={draft.feeBps ?? ""} inputMode="numeric" onChange={(event) => set("feeBps", event.target.value ? Number(event.target.value) : null)} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />
          </label>
          {textField("Deployment transaction hash", "deploymentTxHash")}
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">Deployment block</span>
            <input value={draft.deploymentBlock ?? ""} inputMode="numeric" onChange={(event) => set("deploymentBlock", event.target.value ? Number(event.target.value) : null)} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />
          </label>
          {textField("ABI identifier", "abiId")}
          {textField("Source or artifact reference", "artifactRef", "Repository path or public URL")}
          {textField("Bytecode hash", "bytecodeHash")}
          {textField("Script hash", "scriptHash")}
          {textField("Explorer URL", "explorerUrl", "https://…")}
          {textField("Notes", "notes", "Known roles, fees, caveats, or recovery behavior", true)}
          <div className="rounded-lg border border-border bg-background/50 p-3 md:col-span-2">
            <div className="text-xs font-medium text-muted-foreground">Verification status</div>
            <div className="mt-1 text-sm">{STATUS_LABEL[draft.verificationStatus]}</div>
            <p className="mt-1 text-xs text-muted-foreground">{draft.verificationDetails || "Saving metadata does not verify or activate a contract."}</p>
          </div>
          <div className="md:col-span-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-200">
            Do not enter private keys, API keys, seed phrases, passwords, or credentials. Saving a record never deploys a contract or enables trading.
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-border p-4">
          <button onClick={onClose} className="rounded-lg border border-border px-4 py-2 text-sm hover:bg-white/5">Cancel</button>
          <button onClick={() => onSave(draft)} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90">Save record</button>
        </div>
      </div>
    </div>
  );
}

export function ExchangeContractRegistry() {
  const queryClient = useQueryClient();
  const [records, setRecords] = useState<ExchangeContractRecord[]>([]);
  const [editing, setEditing] = useState<ExchangeContractRecord | null>(null);
  const [filter, setFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [notice, setNotice] = useState("");
  const [copiedId, setCopiedId] = useState("");

  const query = useQuery({
    queryKey: ["admin-exchange-contract-registry"],
    queryFn: async () => {
      const response = await adminFetch("/api/admin/contracts/registry");
      if (!response.ok) throw new Error("Could not load the contract registry.");
      return response.json() as Promise<{ records: ExchangeContractRecord[] }>;
    },
  });

  useEffect(() => {
    if (query.data?.records) setRecords(query.data.records);
  }, [query.data]);

  const saveMutation = useMutation({
    mutationFn: async (next: ExchangeContractRecord[]) => {
      const response = await adminFetch("/api/admin/contracts/registry", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ records: next }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Could not save registry.");
      return body as { records: ExchangeContractRecord[] };
    },
    onSuccess: (body) => {
      setRecords(body.records);
      queryClient.setQueryData(["admin-exchange-contract-registry"], body);
      setNotice("Contract registry saved. Trading settings were not changed.");
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : "Could not save registry."),
  });

  const verifyMutation = useMutation({
    mutationFn: async (id: string) => {
      const response = await adminFetch("/api/admin/contracts/registry/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Verification failed.");
      return body as { record: ExchangeContractRecord; tradingConfigurationChanged: false };
    },
    onSuccess: ({ record }) => {
      setRecords((current) => current.map((item) => item.id === record.id ? record : item));
      setNotice(record.verificationDetails);
      queryClient.invalidateQueries({ queryKey: ["admin-exchange-contract-registry"] });
    },
    onError: (error) => setNotice(error instanceof Error ? error.message : "Verification failed."),
  });

  const visibleRecords = useMemo(() => {
    const queryText = filter.trim().toLowerCase();
    return records.filter((record) => {
      const haystack = [
        record.id, record.network, record.ecosystem, record.product, record.contractType,
        record.label, record.address, record.deployer, record.owner, record.relayer,
        record.feeRecipient, record.deploymentTxHash, record.abiId, record.artifactRef,
        record.notes, record.verificationDetails,
      ].filter(Boolean).join(" ").toLowerCase();
      return (!queryText || haystack.includes(queryText)) &&
        (statusFilter === "all" || record.verificationStatus === statusFilter);
    });
  }, [records, filter, statusFilter]);

  const editRecord = (next: ExchangeContractRecord) => {
    setRecords((current) => current.map((record) => record.id === next.id ? next : record));
    setEditing(null);
  };

  const copy = async (id: string, value: string | null) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(""), 1400);
    } catch {
      setNotice("Clipboard access is unavailable in this browser.");
    }
  };

  const exportJson = () => downloadFile(
    "orahdex-contract-registry.json",
    JSON.stringify({ exportedAt: new Date().toISOString(), records }, null, 2),
    "application/json",
  );

  const exportCsv = () => {
    const columns: (keyof ExchangeContractRecord)[] = [
      "id", "network", "ecosystem", "chainId", "product", "contractType", "label",
      "address", "deployer", "owner", "relayer", "feeRecipient", "feeBps",
      "deploymentTxHash", "deploymentBlock", "abiId", "artifactRef", "bytecodeHash",
      "scriptHash", "explorerUrl", "verificationStatus", "verificationDetails",
      "lastVerifiedAt", "notes", "source",
    ];
    const csv = [
      columns.map(csvCell).join(","),
      ...records.map((record) => columns.map((column) => csvCell(record[column])).join(",")),
    ].join("\r\n");
    downloadFile("orahdex-contract-registry.csv", csv, "text/csv;charset=utf-8");
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border p-5">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck size={18} className="text-primary" />
            <h3 className="text-lg font-semibold">Exchange contract registry</h3>
          </div>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
            One saved inventory for EVM contracts, settlement scripts, fee routes, and deployment evidence.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={() => setEditing(createRecord())} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-white/5">
            <Plus size={15} /> Add record
          </button>
          <button onClick={exportJson} disabled={!records.length} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-white/5 disabled:opacity-50">
            <Download size={15} /> JSON
          </button>
          <button onClick={exportCsv} disabled={!records.length} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-white/5 disabled:opacity-50">
            <FileText size={15} /> CSV
          </button>
          <button onClick={() => saveMutation.mutate(records)} disabled={saveMutation.isPending || !records.length} className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
            <Save size={15} /> {saveMutation.isPending ? "Saving…" : "Save registry"}
          </button>
        </div>
      </div>

      <div className="space-y-3 p-4">
        <div className="flex items-start gap-2 rounded-xl border border-sky-500/20 bg-sky-500/5 p-3 text-xs text-sky-100">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>Saving or verifying records does not deploy contracts, change escrow settings, or enable trading. Private keys and credentials are never part of this registry.</span>
        </div>

        <WalletOrderbookDeployment />

        {notice && (
          <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-background/60 p-3 text-xs text-muted-foreground">
            <span>{notice}</span>
            <button onClick={() => setNotice("")} aria-label="Dismiss message"><X size={14} /></button>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <label className="relative min-w-[220px] flex-1">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Search network, address, role…" className="w-full rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-sm" />
          </label>
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} className="rounded-lg border border-border bg-background px-3 py-2 text-sm">
            <option value="all">All statuses</option>
            {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <button onClick={() => query.refetch()} disabled={query.isFetching} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm hover:bg-white/5">
            <RefreshCw size={14} className={query.isFetching ? "animate-spin" : ""} /> Refresh
          </button>
        </div>

        {query.isLoading ? (
          <div className="py-10 text-center text-sm text-muted-foreground">Loading contract registry…</div>
        ) : query.isError ? (
          <div className="rounded-lg border border-red-500/20 bg-red-500/5 p-4 text-sm text-red-200">
            {query.error instanceof Error ? query.error.message : "Could not load the registry."}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full min-w-[930px] text-left text-sm">
              <thead className="bg-background/70 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-3 py-3">Network / contract</th>
                  <th className="px-3 py-3">Address</th>
                  <th className="px-3 py-3">Roles / fees</th>
                  <th className="px-3 py-3">Status</th>
                  <th className="px-3 py-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {visibleRecords.map((record) => (
                  <tr key={record.id} className="border-t border-border align-top hover:bg-white/[0.02]">
                    <td className="px-3 py-3">
                      <div className="font-medium">{record.label}</div>
                      <div className="mt-1 text-xs text-muted-foreground">{record.network}{record.chainId ? ` · ${record.chainId}` : ""} · {record.contractType}</div>
                      {record.product && <div className="mt-1 text-xs text-muted-foreground">{record.product}</div>}
                    </td>
                    <td className="max-w-[260px] px-3 py-3">
                      {record.address ? (
                        <>
                          <div className="break-all font-mono text-xs">{record.address}</div>
                          <div className="mt-1 flex flex-wrap gap-2">
                            <button onClick={() => void copy(`${record.id}-address`, record.address)} className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
                              {copiedId === `${record.id}-address` ? <Check size={12} /> : <Copy size={12} />} Copy
                            </button>
                            {record.explorerUrl && <a href={record.explorerUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline"><ExternalLink size={12} /> Explorer</a>}
                          </div>
                        </>
                      ) : <span className="text-xs text-muted-foreground">Address not recorded</span>}
                      {record.deploymentTxHash && <div className="mt-2 break-all font-mono text-[10px] text-muted-foreground">tx {record.deploymentTxHash}</div>}
                    </td>
                    <td className="px-3 py-3 text-xs text-muted-foreground">
                      {record.deployer && <div>Deployer: <span className="font-mono">{record.deployer}</span></div>}
                      {record.owner && <div>Owner: <span className="font-mono">{record.owner}</span></div>}
                      {record.relayer && <div>Relayer: <span className="font-mono">{record.relayer}</span></div>}
                      {record.feeRecipient && <div>Fee recipient: <span className="font-mono">{record.feeRecipient}</span></div>}
                      {record.feeBps !== null && <div className="mt-1">Fee: {record.feeBps} bps</div>}
                      {!record.deployer && !record.owner && !record.relayer && !record.feeRecipient && record.feeBps === null && <span>—</span>}
                    </td>
                    <td className="px-3 py-3">
                      <span className={`inline-flex whitespace-nowrap rounded-full border px-2 py-1 text-[11px] ${statusClass(record.verificationStatus)}`}>
                        {record.verificationStatus === "interface_verified" && <CheckCircle2 size={12} className="mr-1" />}
                        {STATUS_LABEL[record.verificationStatus]}
                      </span>
                      {record.verificationDetails && <div className="mt-2 max-w-[230px] text-[11px] leading-4 text-muted-foreground">{record.verificationDetails}</div>}
                      {record.lastVerifiedAt && <div className="mt-1 text-[10px] text-muted-foreground">Checked {record.lastVerifiedAt}</div>}
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-col items-start gap-2">
                        <button onClick={() => setEditing(record)} className="text-xs text-primary hover:underline">Edit</button>
                        {record.artifactRef && <button onClick={() => void copy(`${record.id}-artifact`, record.artifactRef)} className="inline-flex items-center gap-1 text-xs text-primary hover:underline"><Copy size={12} /> Copy artifact ref</button>}
                        {record.ecosystem === "EVM" && record.address && record.address !== "native" && (
                          <button onClick={() => verifyMutation.mutate(record.id)} disabled={verifyMutation.isPending} className="inline-flex items-center gap-1 text-xs text-emerald-300 hover:underline disabled:opacity-50">
                            <RefreshCw size={12} className={verifyMutation.isPending ? "animate-spin" : ""} /> Verify
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!visibleRecords.length && (
                  <tr><td colSpan={5} className="px-4 py-10 text-center text-sm text-muted-foreground">No records match this filter.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        )}
        <div className="text-xs text-muted-foreground">{visibleRecords.length} of {records.length} records shown. EVM checks use public, read-only RPC endpoints.</div>
      </div>

      {editing && <RecordEditor record={editing} onClose={() => setEditing(null)} onSave={editRecord} />}
    </section>
  );
}
