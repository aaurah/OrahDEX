/**
 * ManualImportSheet — hybrid imToken / Guarda / Atomic / MetaMask style
 * bottom-sheet for linking a public chain address in watch-only mode.
 * Private keys are never entered into or sent by this component.
 */

import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Eye, CheckCircle2, AlertCircle, ArrowRight, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";

// ─── Types ────────────────────────────────────────────────────────────────────

type ChainFamily = "evm" | "bsv" | "btc" | "bch" | "tron" | "solana" | "xrp" | "ltc" | "doge";

export interface ImportChain {
  id: string;
  name: string;
  symbol: string;
  color: string;
  family: ChainFamily;
}

interface Props {
  open: boolean;
  chain: ImportChain | null;
  existingAddress?: string | null;
  onClose: () => void;
  onSave:   (chain: ImportChain, address: string) => void;
  onRemove: (chain: ImportChain) => void;
}

// ─── Address validation ───────────────────────────────────────────────────────

function isValidAddress(family: ChainFamily, raw: string): boolean {
  const a = raw.trim();
  switch (family) {
    case "evm":    return /^0x[0-9a-fA-F]{40}$/.test(a);
    case "bsv":    return /^1[1-9A-HJ-NP-Za-km-z]{24,33}$/.test(a);
    case "btc":    return /^(1[1-9A-HJ-NP-Za-km-z]{24,33}|3[1-9A-HJ-NP-Za-km-z]{24,33}|bc1[a-zA-HJ-NP-Z0-9]{25,89})$/.test(a);
    case "bch":    return /^(bitcoincash:[qp][0-9a-z]{41}|[qp][0-9a-z]{41}|1[1-9A-HJ-NP-Za-km-z]{24,33})$/i.test(a);
    case "solana": return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
    case "tron":   return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
    case "xrp":    return /^r[1-9A-HJ-NP-Za-km-z]{24,33}$/.test(a);
    case "ltc":    return /^(L[a-km-zA-HJ-NP-Z1-9]{26,33}|M[a-km-zA-HJ-NP-Z1-9]{26,33}|ltc1[a-z0-9]{25,87})$/.test(a);
    case "doge":   return /^D[5-9A-HJ-NP-Za-km-z]{33}$/.test(a);
    default:       return a.length >= 10;
  }
}

// ─── Placeholder text per chain ───────────────────────────────────────────────

const PLACEHOLDERS: Record<ChainFamily, string> = {
  evm:    "0x…  EVM address",
  bsv:    "1…  P2PKH BSV address",
  btc:    "bc1q… / 1… / 3…",
  bch:    "bitcoincash:q… or 1…",
  solana: "Base58 Solana address",
  tron:   "T…  Tron address (34 chars)",
  xrp:    "r…  XRP Ledger address",
  ltc:    "L… / M… / ltc1…",
  doge:   "D…  Dogecoin address",
};

// ─── Component ────────────────────────────────────────────────────────────────

export function ManualImportSheet({ open, chain, existingAddress, onClose, onSave, onRemove }: Props) {
  const [input, setInput]           = useState("");
  const [addrValid, setAddrValid]   = useState(false);
  const [error, setError]           = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);

  const reset = () => {
    setInput("");
    setAddrValid(false);
    setError("");
    setConfirmRemove(false);
  };

  const handleClose = () => { reset(); onClose(); };

  const handleInput = (val: string) => {
    setInput(val);
    setError("");
    setAddrValid(val.trim().length > 0 && isValidAddress(chain!.family, val.trim()));
  };

  const handleSave = () => {
    if (!chain) return;
    if (!addrValid) return;
    onSave(chain, input.trim());
    reset();
  };

  const handleRemove = () => {
    if (!chain) return;
    onRemove(chain);
    reset();
  };

  if (!chain) return null;

  const placeholder = PLACEHOLDERS[chain.family];

  return (
    <AnimatePresence>
      {open && (
        <>
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            onClick={handleClose}
            className="fixed inset-0 z-[200] bg-black/75 backdrop-blur-sm"
          />

          {/* Sheet */}
          <motion.div
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", stiffness: 320, damping: 32 }}
            className="fixed bottom-0 left-0 right-0 z-[200] rounded-t-3xl bg-card border-t border-border shadow-2xl max-h-[92vh] flex flex-col"
          >
            {/* Drag handle */}
            <div className="flex justify-center pt-3 pb-1 shrink-0">
              <div className="w-10 h-1 rounded-full bg-border/70" />
            </div>

            {/* Header */}
            <div className="flex items-center gap-3 px-5 py-3.5 border-b border-border shrink-0">
              <div
                className="w-11 h-11 rounded-2xl flex items-center justify-center font-bold text-sm text-white shadow-lg shrink-0"
                style={{ background: `linear-gradient(135deg, ${chain.color}cc, ${chain.color})` }}
              >
                {chain.symbol.slice(0, 3)}
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-base font-bold text-foreground">Link {chain.name}</h3>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  {existingAddress
                    ? `Currently: ${existingAddress.slice(0, 10)}…${existingAddress.slice(-5)}`
                    : "No address linked — add a public address to watch"}
                </p>
              </div>
              <button
                onClick={handleClose}
                className="p-2 rounded-xl text-muted-foreground hover:text-foreground hover:bg-secondary/60 transition-colors shrink-0"
              >
                <X size={18} />
              </button>
            </div>

            {/* Scrollable body */}
            <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">

              <div className="flex gap-2 p-3 rounded-xl bg-primary/8 border border-primary/20 text-xs text-muted-foreground leading-relaxed">
                <Eye size={13} className="text-primary shrink-0 mt-0.5" />
                <span>
                  <strong className="text-foreground">Watch-only:</strong> paste a public address to view its balance.
                  This does not import a signing key. Connect a supported wallet to sign transactions.
                </span>
              </div>

              {/* Input */}
              <div className="space-y-2">
                <label className="text-[10px] font-bold text-muted-foreground uppercase tracking-widest">
                  {chain.name} Public Address
                </label>
                <textarea
                  value={input}
                  onChange={e => handleInput(e.target.value)}
                  placeholder={placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  rows={3}
                  className={cn(
                    "w-full px-3.5 py-3 rounded-xl border bg-secondary/40 text-sm font-mono text-foreground placeholder:text-muted-foreground/40 resize-none focus:outline-none focus:ring-2 transition-all",
                    error
                      ? "border-red-500/60 focus:ring-red-500/25"
                      : addrValid
                      ? "border-green-500/50 focus:ring-green-500/25"
                      : "border-border focus:ring-primary/25",
                  )}
                />

                {/* Validation feedback */}
                {addrValid && !error && (
                  <p className="flex items-center gap-1.5 text-xs text-green-400">
                    <CheckCircle2 size={12} /> Valid {chain.name} address format
                  </p>
                )}
                {error && (
                  <p className="flex items-center gap-1.5 text-xs text-red-400">
                    <AlertCircle size={12} /> {error}
                  </p>
                )}
              </div>

              {/* Primary save button */}
              <button
                onClick={handleSave}
                disabled={!addrValid}
                className="w-full py-3.5 rounded-xl bg-primary text-primary-foreground font-bold text-sm disabled:opacity-35 flex items-center justify-center gap-2 transition-all active:scale-[0.98]"
              >
                <ArrowRight size={16} />
                Link Address
              </button>

              {/* Remove / unlink */}
              {existingAddress && (
                <div>
                  {!confirmRemove ? (
                    <button
                      onClick={() => setConfirmRemove(true)}
                      className="w-full py-2.5 rounded-xl border border-red-500/25 text-xs font-semibold text-red-400/80 hover:bg-red-500/8 hover:text-red-400 flex items-center justify-center gap-1.5 transition-all"
                    >
                      <Trash2 size={12} /> Unlink this address
                    </button>
                  ) : (
                    <div className="flex gap-2">
                      <button
                        onClick={() => setConfirmRemove(false)}
                        className="flex-1 py-2.5 rounded-xl border border-border text-xs font-semibold text-muted-foreground hover:bg-secondary/60 transition-all"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleRemove}
                        className="flex-1 py-2.5 rounded-xl bg-red-500/15 border border-red-500/30 text-xs font-bold text-red-400 hover:bg-red-500/25 transition-all"
                      >
                        Confirm Unlink
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Safe padding for iOS home bar */}
              <div className="h-4" />
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
