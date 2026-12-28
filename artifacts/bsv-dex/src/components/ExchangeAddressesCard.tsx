/**
 * ExchangeAddressesCard
 *
 * Collapsible card that shows the user's personal exchange deposit addresses
 * for both EVM (Ethereum) and BSV — fetched from the backend, unique per wallet.
 * Used on the Portfolio pages (mobile and desktop).
 */

import { useState } from "react";
import {
  Wallet, ChevronDown, ChevronUp, Copy, Check,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useWalletStore } from "@/store/useWalletStore";
import { provisionInternalBsvWallet } from "@/hooks/useInternalBsvWallet";

interface AddressRowProps {
  label:     string;
  sublabel:  string;
  color:     string;
  address:   string | null;
  copied:    boolean;
  onCopy:    () => void;
}

function AddressRow({ label, sublabel, color, address, copied, onCopy }: AddressRowProps) {
  return (
    <div className="rounded-xl bg-muted/40 border border-border/40 p-2.5 space-y-1">
      <div className="flex items-center justify-between">
        <span className={cn("text-[10px] font-bold uppercase tracking-wide", color)}>{label}</span>
        <span className="text-[10px] text-muted-foreground">{sublabel}</span>
      </div>
      <div className="flex items-center gap-2">
        <code className="flex-1 text-[11px] font-mono text-foreground truncate">
          {address ?? "—"}
        </code>
        {address && (
          <button
            onClick={onCopy}
            className="shrink-0 p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
            title="Copy address"
          >
            {copied
              ? <Check size={12} className="text-green-400" />
              : <Copy size={12} />}
          </button>
        )}
      </div>
    </div>
  );
}

interface Props {
  walletAddress: string;
  defaultOpen?:  boolean;
}

export function ExchangeAddressesCard({ walletAddress, defaultOpen = false }: Props) {
  const [expanded,  setExpanded]  = useState(defaultOpen);
  const [evmAddr,   setEvmAddr]   = useState<string | null>(walletAddress || null);
  const [bsvAddr,   setBsvAddr]   = useState<string | null>(null);
  const [loading,   setLoading]   = useState(false);
  const [copiedEvm, setCopiedEvm] = useState(false);
  const connectedAddress = useWalletStore(s => s.address);
  const connectedNetwork = useWalletStore(s => s.network);
  const [copiedBsv, setCopiedBsv] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const isOwner = connectedNetwork === "evm" && !!connectedAddress &&
    connectedAddress.toLowerCase() === walletAddress.toLowerCase();

  // Explicit user action only: expanding this card (or tapping retry) is
  // what signs. Nothing here runs on page load/refresh, and a declined
  // signature is not re-prompted until the user taps retry.
  const loadBsvAddress = async (force = false) => {
    if (!walletAddress || bsvAddr || loading) return;
    setEvmAddr(walletAddress);
    if (!isOwner) return;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await provisionInternalBsvWallet({ force });
      setBsvAddr(data.bsvAddress);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Could not load BSV address.");
    } finally {
      setLoading(false);
    }
  };

  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) void loadBsvAddress();
  };

  const copyEvm = () => {
    if (!evmAddr) return;
    navigator.clipboard?.writeText(evmAddr);
    setCopiedEvm(true);
    setTimeout(() => setCopiedEvm(false), 2000);
  };

  const copyBsv = () => {
    if (!bsvAddr) return;
    navigator.clipboard?.writeText(bsvAddr);
    setCopiedBsv(true);
    setTimeout(() => setCopiedBsv(false), 2000);
  };

  return (
    <div className="rounded-2xl border border-border bg-card overflow-hidden">
      {/* Header toggle */}
      <button
        onClick={toggleExpanded}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/30 transition-colors"
      >
        <div className="flex items-center gap-2">
          <Wallet size={13} className="text-primary" />
          <span className="text-xs font-semibold text-foreground">Wallet Settlement Addresses</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-muted-foreground">EVM · BSV</span>
          {expanded
            ? <ChevronUp   size={13} className="text-muted-foreground" />
            : <ChevronDown size={13} className="text-muted-foreground" />}
        </div>
      </button>

      {/* Expanded content */}
      {expanded && (
        <div className="px-4 pb-4 space-y-3 border-t border-border/50 pt-3">
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            Settlement addresses are route-specific. Confirm the displayed network and custody details before sending funds.
          </p>

          {loading ? (
            <div className="space-y-2">
              <div className="h-12 bg-muted/40 rounded-xl animate-pulse" />
              <div className="h-12 bg-muted/40 rounded-xl animate-pulse" />
            </div>
          ) : (
            <div className="space-y-2">
              <AddressRow
                label="EVM (Ethereum)"
                sublabel="Deposit ETH / ERC-20"
                color="text-blue-400"
                address={evmAddr}
                copied={copiedEvm}
                onCopy={copyEvm}
              />
              <AddressRow
                label="BSV"
                sublabel="Deposit Bitcoin SV"
                color="text-orange-400"
                address={bsvAddr}
                copied={copiedBsv}
                onCopy={copyBsv}
              />
            </div>
          )}
          {!loading && !bsvAddr && isOwner && (
            <div className="space-y-1">
              {loadError && <p className="text-[11px] text-amber-400" role="alert">{loadError}</p>}
              <button
                type="button"
                className="text-[11px] font-semibold text-primary underline"
                onClick={() => void loadBsvAddress(true)}
              >
                Sign to load BSV address
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
