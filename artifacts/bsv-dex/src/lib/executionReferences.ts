export type ExecutionKind = "order" | "bsv_intent" | "evm_to_bsv_swap" | "provider_swap";
export interface ExecutionReference {
  subjectType: ExecutionKind;
  id: string;
  walletAddress: string;
}
const KEY = "orahdex:execution-references:v1";
const kinds = new Set(["order", "bsv_intent", "evm_to_bsv_swap", "provider_swap"]);
const normalize = (address: string) => /^0x[0-9a-fA-F]{40}$/.test(address) ? address.toLowerCase() : address;

/** Public identifiers only. Read-access tokens and signatures are never stored. */
function readReferences(): ExecutionReference[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows.filter((row): row is ExecutionReference => !!row &&
      kinds.has(row.subjectType) && /^[a-zA-Z0-9_-]{1,128}$/.test(row.id) &&
      typeof row.walletAddress === "string").slice(0, 40);
  } catch { return []; }
}

export function executionReferences(walletAddress: string): ExecutionReference[] {
  return readReferences().filter(row => normalize(row.walletAddress) === normalize(walletAddress)).slice(0, 20);
}

export function rememberExecutionReference(reference: ExecutionReference): void {
  if (!kinds.has(reference.subjectType) || !/^[a-zA-Z0-9_-]{1,128}$/.test(reference.id)) return;
  try {
    const current = readReferences();
    const safeReference = { subjectType: reference.subjectType, id: reference.id, walletAddress: reference.walletAddress };
    const rows = [safeReference, ...current.filter(row => row.subjectType !== reference.subjectType ||
      row.id !== reference.id || normalize(row.walletAddress) !== normalize(reference.walletAddress))].slice(0, 40);
    localStorage.setItem(KEY, JSON.stringify(rows));
    window.dispatchEvent(new Event("orahdex:execution-references"));
  } catch { /* Storage can be denied in WebView; server history remains authoritative. */ }
}
