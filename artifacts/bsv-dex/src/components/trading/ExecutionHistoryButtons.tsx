import { useEffect, useState } from "react";
import { executionReferences, type ExecutionReference } from "@/lib/executionReferences";

/** Reopening always requires fresh server ownership proof; references grant no access. */
export function ExecutionHistoryButtons({ walletAddress, onOpen }: {
  walletAddress: string | null;
  onOpen(reference: ExecutionReference): void;
}) {
  const [references, setReferences] = useState<ExecutionReference[]>([]);
  useEffect(() => {
    const refresh = () => setReferences(walletAddress ? executionReferences(walletAddress) : []);
    refresh();
    window.addEventListener("orahdex:execution-references", refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener("orahdex:execution-references", refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [walletAddress]);
  if (!references.length) return null;
  return (
    <details className="border-b border-white/10 bg-black p-3 text-xs text-zinc-300">
      <summary data-testid="button-execution-history" className="cursor-pointer text-emerald-400">
        Resume execution tracking ({references.length})
      </summary>
      <p className="mt-2 text-zinc-400">Saved identifiers only. Wallet authorization is required to reload evidence.</p>
      <ul className="mt-2 space-y-2">
        {references.map(reference => (
          <li key={`${reference.subjectType}/${reference.id}`}>
            <button type="button"
              data-testid={`button-resume-execution-${reference.id}`}
              className="min-h-10 break-all rounded border border-white/15 px-3 text-left hover:border-emerald-400 focus-visible:outline focus-visible:outline-emerald-400"
              onClick={() => onOpen(reference)}>
              {reference.subjectType.replaceAll("_", " ")} · {reference.id}
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}
