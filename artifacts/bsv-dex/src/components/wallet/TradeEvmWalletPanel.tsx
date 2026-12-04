import { useState } from "react";
import { ArrowLeft, Loader2, QrCode, RefreshCw, ShieldCheck, Wallet } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useToast } from "@/hooks/use-toast";
import {
  cancelTradeWalletConnect,
  connectTradeInjectedWallet,
  connectTradeWalletConnect,
  type TradeEvmWalletId,
} from "@/lib/tradeEvmWallet";

const INJECTED_WALLETS = [
  { id: "metamask", label: "MetaMask", mark: "🦊" },
  { id: "rabby", label: "Rabby", mark: "🐰" },
  { id: "trust", label: "Trust Wallet", mark: "🔵" },
  { id: "uniswap", label: "Uniswap Wallet", mark: "🦄" },
] as const;

export function TradeEvmWalletPanel({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const { toast } = useToast();
  const [connecting, setConnecting] = useState<TradeEvmWalletId | null>(null);
  const [qrMode, setQrMode] = useState(false);
  const [qrUri, setQrUri] = useState("");
  const [error, setError] = useState("");

  const connectInjected = async (id: typeof INJECTED_WALLETS[number]["id"]) => {
    setConnecting(id);
    setError("");
    try {
      const { address } = await connectTradeInjectedWallet(id);
      toast({ title: "Wallet connected", description: `${address.slice(0, 8)}…${address.slice(-6)}` });
      onDone();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not connect this wallet.";
      setError(message);
      toast({ title: "Wallet connection failed", description: message, variant: "destructive" });
    } finally {
      setConnecting(null);
    }
  };

  const startWalletConnect = async () => {
    setConnecting("walletconnect");
    setError("");
    setQrUri("");
    try {
      const { address } = await connectTradeWalletConnect(setQrUri);
      toast({ title: "Wallet connected", description: `${address.slice(0, 8)}…${address.slice(-6)}` });
      onDone();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not connect using WalletConnect.";
      setError(message);
      setConnecting(null);
    }
  };

  const cancelWalletConnect = async () => {
    await cancelTradeWalletConnect();
    setConnecting(null);
    setQrUri("");
    setError("");
  };

  if (qrMode) {
    return (
      <div className="px-6 py-5 flex flex-col items-center gap-4">
        <button
          type="button"
          onClick={() => {
            void cancelWalletConnect();
            setQrMode(false);
          }}
          className="self-start inline-flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to wallet choices
        </button>
        <div className="text-center">
          <p className="text-sm font-semibold text-foreground">Connect with WalletConnect</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Scan with MetaMask, Rabby, Trust Wallet, Uniswap Wallet, or another compatible wallet.
          </p>
        </div>
        {qrUri ? (
          <div className="rounded-2xl bg-white p-3 shadow-lg">
            <QRCodeSVG value={qrUri} size={208} bgColor="#ffffff" fgColor="#000000" level="M" />
          </div>
        ) : (
          <div className="flex h-[232px] w-[232px] flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-secondary/40">
            {connecting === "walletconnect"
              ? <Loader2 className="h-7 w-7 animate-spin text-primary" />
              : <QrCode className="h-8 w-8 text-primary" />}
            <span className="text-xs text-muted-foreground">
              {connecting === "walletconnect" ? "Preparing secure connection…" : "Start a new QR connection"}
            </span>
          </div>
        )}
        {error && <p role="alert" className="max-w-sm text-center text-xs text-destructive">{error}</p>}
        <div className="flex w-full gap-2">
          <button
            type="button"
            onClick={() => void startWalletConnect()}
            disabled={connecting === "walletconnect"}
            className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground disabled:opacity-60"
          >
            {connecting === "walletconnect" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {qrUri ? "Regenerate QR" : "Generate WalletConnect QR"}
          </button>
          {connecting === "walletconnect" && (
            <button
              type="button"
              onClick={() => void cancelWalletConnect()}
              className="rounded-xl border border-border px-4 py-3 text-sm text-muted-foreground"
            >
              Cancel
            </button>
          )}
        </div>
        <p className="inline-flex items-center gap-1.5 text-[10px] text-muted-foreground">
          <ShieldCheck className="h-3.5 w-3.5 text-primary" />
          Pairing only. No order or transaction is sent by connecting.
        </p>
      </div>
    );
  }

  return (
    <div className="px-6 py-5">
      <p className="mb-4 text-xs text-muted-foreground">
        Connect a wallet already installed in this browser, or use WalletConnect QR.
      </p>
      <div className="grid grid-cols-2 gap-2">
        {INJECTED_WALLETS.map(wallet => (
          <button
            key={wallet.id}
            type="button"
            onClick={() => void connectInjected(wallet.id)}
            disabled={connecting !== null}
            className="flex min-h-16 items-center gap-3 rounded-xl border border-border bg-secondary/40 px-3 py-3 text-left hover:border-primary/40 hover:bg-primary/5 disabled:opacity-60"
          >
            <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-background text-lg">
              {connecting === wallet.id ? <Loader2 className="h-4 w-4 animate-spin" /> : wallet.mark}
            </span>
            <span className="text-xs font-semibold text-foreground">{wallet.label}</span>
          </button>
        ))}
      </div>
      {error && <p role="alert" className="mt-3 text-xs text-destructive">{error}</p>}
      <button
        type="button"
        onClick={() => setQrMode(true)}
        className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-sm font-semibold text-primary hover:bg-primary/10"
      >
        <QrCode className="h-4 w-4" />
        WalletConnect QR
      </button>
      <p className="mt-4 inline-flex items-center gap-1.5 text-[10px] text-muted-foreground">
        <Wallet className="h-3.5 w-3.5" />
        OrahDEX never asks for your wallet seed phrase to connect.
      </p>
      <button
        type="button"
        onClick={onBack}
        className="mt-4 inline-flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> Back to all wallet options
      </button>
    </div>
  );
}
