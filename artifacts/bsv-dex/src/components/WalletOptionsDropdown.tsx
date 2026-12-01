import { useRef, useState, useEffect } from 'react';
import { LogOut, Wallet, Copy, Check, ChevronDown, ArrowLeftRight, Link2 } from 'lucide-react';
import { useWalletStore, type WalletNetwork } from '@/store/useWalletStore';
import { useWalletModalStore } from '@/store/useWalletModalStore';
import { ChainSwitcherDropdown } from './ChainSwitcherDropdown';
import { cn, getProviderLabel } from '@/lib/utils';
import { getWalletNetworkOptions } from '@/lib/walletNetworkOptions';
import { getDerivedAddresses } from '@/lib/walletPin';
import { useLocation } from 'wouter';

function shortenAddress(addr: string) {
  if (!addr) return '';
  if (addr.includes('@')) return addr; // paymail
  return addr.length > 12 ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : addr;
}

interface Props {
  compact?: boolean;
}

const NETWORK_LABELS: Record<WalletNetwork, string> = {
  evm: 'EVM', bsv: 'BSV', 'bsv-test': 'BSV-T', btc: 'BTC', sol: 'SOL', tron: 'TRX', bch: 'BCH',
  xrp: 'XRP', ltc: 'LTC', doge: 'DOGE',
};
const NETWORK_ICONS: Record<WalletNetwork, string> = {
  evm: '⟠', bsv: '₿', 'bsv-test': '₿', btc: '₿', sol: '◎', tron: '⊕', bch: '฿',
  xrp: '✕', ltc: 'Ł', doge: 'Ð',
};

export function WalletOptionsDropdown({ compact = false }: Props) {
  const {
    address, provider, network, balance,
    disconnect, switchNetworkType,
    internalBsvAddress, internalBtcAddress, internalSolAddress, internalEvmAddress, internalBchAddress,
    internalXrpAddress, internalLtcAddress, internalDogeAddress, internalTronAddress,
    networkConnections,
  } = useWalletStore();
  const { open: openWalletModal } = useWalletModalStore();
  const [, setLocation] = useLocation();
  const [open, setOpen]           = useState(false);
  const [copied, setCopied]       = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Element;
      if (target?.closest?.('[role="dialog"]')) return;
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  if (!address) return null;

  const balanceLabel = balance
    ? `${parseFloat(balance).toFixed(4)} ${
        network === 'evm'  ? 'ETH'  :
        network === 'bsv' || network === 'bsv-test' ? 'BSV' :
        network === 'sol'  ? 'SOL'  :
        network === 'bch'  ? 'BCH'  :
        network === 'tron' ? 'TRX'  :
        network === 'xrp'  ? 'XRP'  :
        network === 'ltc'  ? 'LTC'  :
        network === 'doge' ? 'DOGE' : 'BTC'
      }`
    : null;

  const copyAddress = () => {
    navigator.clipboard.writeText(address).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const handleDisconnect = () => {
    setOpen(false);
    if (provider === "reown") {
      import("@/lib/reown-appkit").then(({ disconnectReown }) => disconnectReown()).catch(() => {});
    }
    disconnect();
  };

  const handleSwitchWallet = () => {
    setOpen(false);
    disconnect();
    openWalletModal();
  };

  const persistedAddresses = getDerivedAddresses(internalEvmAddress ?? address);
  const networkOptions = getWalletNetworkOptions(network, address, {
    evm: networkConnections?.evm?.address ?? internalEvmAddress,
    bsv: networkConnections?.bsv?.address ?? internalBsvAddress ?? persistedAddresses?.bsv ?? null,
    btc: networkConnections?.btc?.address ?? internalBtcAddress ?? persistedAddresses?.btc ?? null,
    sol: networkConnections?.sol?.address ?? internalSolAddress ?? persistedAddresses?.sol ?? null,
    bch: networkConnections?.bch?.address ?? internalBchAddress ?? persistedAddresses?.bch ?? null,
    xrp: networkConnections?.xrp?.address ?? internalXrpAddress ?? persistedAddresses?.xrp ?? null,
    ltc: networkConnections?.ltc?.address ?? internalLtcAddress ?? persistedAddresses?.ltc ?? null,
    doge: networkConnections?.doge?.address ?? internalDogeAddress ?? persistedAddresses?.doge ?? null,
    tron: networkConnections?.tron?.address ?? internalTronAddress ?? persistedAddresses?.tron ?? null,
  });
  const isWatchOnly = (net: WalletNetwork, hasAddress: boolean) => {
    const connection = networkConnections?.[net];
    if (connection) return connection.watchOnly;
    return hasAddress && net !== network && provider !== "orah-wallet";
  };
  const isConnectableNetwork = (net: WalletNetwork) =>
    ["evm", "bsv", "btc", "sol", "tron"].includes(net);
  const linkedNetworkCount = networkOptions.filter(option =>
    option.active
      ? !isWatchOnly(option.network, !!option.address)
      : (!!networkConnections?.[option.network] && !networkConnections[option.network]!.watchOnly) ||
        (provider === "orah-wallet" && !!option.address)
  ).length;

  return (
    <div ref={ref} className="relative">
      {/* Trigger button */}
      {compact ? (
        <button
          onClick={() => setOpen(v => !v)}
          className="flex items-center gap-1.5 bg-muted/60 border border-border/50 px-2.5 py-[5px] rounded-lg active:opacity-70 transition-opacity max-w-[160px]"
        >
          <div className="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse shrink-0" />
          <div className="flex flex-col items-start min-w-0">
            <span className="text-[11px] font-mono text-foreground leading-tight truncate">
              {shortenAddress(address)}
            </span>
            {balanceLabel && (
              <span className="text-[9px] text-green-500 font-semibold leading-tight">{balanceLabel}</span>
            )}
          </div>
          <ChevronDown className={cn('w-3 h-3 text-muted-foreground shrink-0 transition-transform', open && 'rotate-180')} />
        </button>
      ) : (
        <button
          onClick={() => setOpen(v => !v)}
          className="flex items-center gap-2 bg-muted/60 border border-border/50 px-3 py-1.5 rounded-xl hover:bg-muted transition-colors"
        >
          <div className="w-2 h-2 rounded-full bg-green-400 animate-pulse shrink-0" />
          <div className="flex flex-col items-start">
            {provider && (
              <span className="text-[10px] text-muted-foreground leading-none">
                {getProviderLabel(provider)}
              </span>
            )}
            <span className="text-sm font-mono text-foreground leading-tight">
              {shortenAddress(address)}
            </span>
          </div>
          {balanceLabel && (
            <span className="text-[10px] font-semibold text-green-500 bg-green-500/10 border border-green-500/20 px-1.5 py-0.5 rounded">
              {balanceLabel}
            </span>
          )}
          <ChevronDown className={cn('w-3.5 h-3.5 text-muted-foreground transition-transform', open && 'rotate-180')} />
        </button>
      )}

      {/* Dropdown panel */}
      {open && (
        <div className={cn(
          'absolute z-50 mt-2 max-h-[min(80dvh,720px)] overflow-y-auto overscroll-contain bg-card border border-border rounded-2xl shadow-2xl shadow-black/20',
          compact ? 'right-0 w-64' : 'right-0 w-72'
        )}>
          {/* Header */}
          <div className="px-4 pt-4 pb-3 border-b border-border">
            <div className="flex items-center justify-between mb-1">
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground font-medium">
                  {getProviderLabel(provider)} · {network?.toUpperCase()}
                </span>
              </div>
              <button
                onClick={copyAddress}
                className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground transition-colors"
                title="Copy address"
              >
                {copied ? <Check className="w-3 h-3 text-green-500" /> : <Copy className="w-3 h-3" />}
                {copied ? 'Copied!' : 'Copy'}
              </button>
            </div>
            <p className="text-sm font-mono text-foreground break-all leading-snug">{address}</p>
            {balanceLabel && (
              <p className="text-xs text-green-500 font-semibold mt-1">{balanceLabel}</p>
            )}
          </div>

          {/* Show every supported account slot; missing chain addresses stay explicit. */}
          <div className="px-3 py-2.5 border-b border-border">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-[9px] text-muted-foreground uppercase tracking-wider font-semibold">Networks</p>
              <p className="text-[9px] text-muted-foreground">
                {linkedNetworkCount} of {networkOptions.length} linked
              </p>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {networkOptions.map(({ network: net, address: networkAddress, active }) => {
                const watchOnly = isWatchOnly(net, !!networkAddress);
                const status = watchOnly
                  ? "Watch only"
                  : active ? "Active" : networkAddress ? "Linked" : isConnectableNetwork(net) ? "Connect" : "Link address";
                const label = net === "bsv" && network === "bsv-test" ? NETWORK_LABELS["bsv-test"] : NETWORK_LABELS[net];
                return (
                  <button
                    key={net}
                    type="button"
                    data-testid={`wallet-network-${net}`}
                    aria-label={`${label}: ${status}`}
                    title={watchOnly
                      ? `${label} public address is view-only; connect a wallet to switch`
                      : networkAddress
                        ? `${label} wallet address available`
                        : isConnectableNetwork(net)
                          ? `Connect a ${label} wallet`
                          : `Link a public ${label} address for viewing only`}
                    onClick={() => {
                      if (active && !watchOnly) return;
                      setOpen(false);
                      if (!active && networkAddress && !watchOnly) switchNetworkType(net);
                      else {
                        const target = net === "bsv-test" ? "bsv" : net;
                        if (window.location.pathname.replace(/\/+$/, "") === "/wallet") {
                          window.dispatchEvent(new CustomEvent("orah:wallet-connect-network", {
                            detail: { network: target },
                          }));
                        } else {
                          setLocation(`/wallet?tab=addresses&connect=${encodeURIComponent(target)}`);
                        }
                      }
                    }}
                    disabled={active && !watchOnly}
                    className={cn(
                      "flex min-h-14 min-w-0 flex-col items-center justify-center gap-0.5 rounded-lg border px-1 py-1.5 transition-colors",
                      active
                        ? "border-primary/40 bg-primary/15 text-primary"
                        : networkAddress
                          ? "border-border/50 bg-muted/30 text-foreground hover:bg-muted"
                          : "border-border/40 bg-card text-muted-foreground hover:border-primary/35 hover:bg-primary/5",
                    )}
                  >
                    <span className="flex items-center gap-1 text-[10px] font-bold leading-none">
                      <span className="text-sm">{NETWORK_ICONS[net]}</span>
                      {label}
                    </span>
                    <span className={cn(
                      "inline-flex items-center gap-0.5 text-[8px] leading-none",
                      active && !watchOnly
                        ? "text-primary"
                        : networkAddress && !watchOnly
                          ? "text-green-500"
                          : "text-muted-foreground",
                    )}>
                      {(!networkAddress || watchOnly) && <Link2 className="h-2.5 w-2.5" />}
                      {status}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Change EVM chain */}
          {network === 'evm' && (
            <div className="px-4 py-3 border-b border-border">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider mb-2 font-semibold">Change EVM Chain</p>
              <ChainSwitcherDropdown inline />
            </div>
          )}

          {/* Actions */}
          <div className="p-2 flex flex-col gap-1">
                <button
                  onClick={handleSwitchWallet}
                  className="flex items-center gap-3 w-full px-3 py-2.5 rounded-xl hover:bg-muted/60 transition-colors text-left"
                >
                  <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
                    <ArrowLeftRight className="w-4 h-4 text-primary" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-foreground">Switch Wallet</p>
                    <p className="text-[11px] text-muted-foreground">Connect a different wallet</p>
                  </div>
                </button>

                <button
                  onClick={handleDisconnect}
                  className="flex items-center gap-3 w-full px-3 py-2.5 rounded-xl hover:bg-destructive/10 transition-colors text-left"
                >
                  <div className="w-8 h-8 rounded-lg bg-destructive/10 flex items-center justify-center shrink-0">
                    <LogOut className="w-4 h-4 text-destructive" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-destructive">Disconnect</p>
                    <p className="text-[11px] text-muted-foreground">Remove wallet from OrahDEX</p>
                  </div>
                </button>
          </div>
        </div>
      )}
    </div>
  );
}
