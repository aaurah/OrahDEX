import { useState } from "react";
import { AlertTriangle, CheckCircle2, Fingerprint, Loader2, ShieldCheck } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { getImportedWallet, unlockWithPasskey, unlockWithPin } from "@/lib/walletPin";
import {
  importPasskeyWalletSecret,
  listPasskeyWallets,
  retryPasskeyBackup,
} from "@/lib/passkeyWallet";
import { isPrfProtectedPasskeyBackup } from "@/lib/passkeyCrypto";
import { usePinPromptStore } from "@/store/usePinPromptStore";
import { useToast } from "@/hooks/use-toast";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  address: string | null;
}

export function ImportedWalletRecoveryDialog({ open, onOpenChange, address }: Props) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<boolean | null>(null);

  const imported = address ? getImportedWallet(address) : null;
  const existingPasskeyWallet = address
    ? listPasskeyWallets().find(wallet =>
        wallet.address.toLowerCase() === address.toLowerCase() &&
        isPrfProtectedPasskeyBackup(wallet.encryptedKey),
      )
    : null;

  const close = () => {
    if (busy) return;
    setSaved(null);
    onOpenChange(false);
  };

  const setupOrRetry = async () => {
    if (!address || !imported) return;
    setBusy(true);
    setSaved(null);
    let secret: string | null = null;
    try {
      if (existingPasskeyWallet) {
        const ok = await retryPasskeyBackup(address);
        setSaved(ok);
        toast({
          title: ok ? "Encrypted backup saved" : "Backup not confirmed",
          description: ok
            ? "Your passkey wallet backup is available to restore with the same synced passkey."
            : "The server did not confirm the backup. Keep your recovery phrase safe and retry later.",
          variant: ok ? "default" : "destructive",
        });
        return;
      }

      secret = imported.protectedBy === "pin"
        ? await usePinPromptStore.getState().prompt({
            address,
            title: "Unlock wallet for recovery",
            subtitle: "Enter this wallet’s existing PIN. It is checked on this device and is not uploaded.",
            verify: pin => unlockWithPin(address, pin),
          })
        : await unlockWithPasskey(address);

      const result = await importPasskeyWalletSecret(
        secret,
        imported.keyKind,
        imported.label || "OrahDEX Wallet",
        imported.address,
      );
      setSaved(result.cloudBackupSaved);
      toast({
        title: result.cloudBackupSaved ? "Passkey recovery is ready" : "Passkey created on this device",
        description: result.cloudBackupSaved
          ? "The encrypted backup was saved. Restore requires the same passkey synced by your passkey provider."
          : "Cloud backup was not confirmed. Your wallet remains on this device; keep the recovery phrase safe.",
        variant: result.cloudBackupSaved ? "default" : "destructive",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not set up passkey recovery.";
      toast({ title: "Recovery setup failed", description: message, variant: "destructive" });
    } finally {
      secret = null;
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={value => { if (!value) close(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Fingerprint className="h-5 w-5 text-primary" />
            Cross-device wallet recovery
          </DialogTitle>
          <DialogDescription className="text-left leading-relaxed">
            This imported wallet is currently stored in this browser. Create a passkey backup so it can be restored on another browser or device.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <div className="rounded-xl border border-border bg-secondary/30 p-3">
            <p className="font-medium text-foreground">What will happen</p>
            <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-muted-foreground">
              <li>• You unlock the existing wallet, then create a passkey.</li>
              <li>• Only encrypted wallet data is sent for backup; the phrase or key stays on your device.</li>
              <li>• No transaction is made and no funds are moved.</li>
              <li>• Recovery on another device depends on your passkey provider syncing the passkey.</li>
            </ul>
          </div>

          {!existingPasskeyWallet && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100/90">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <span>Keep your recovery phrase or private key backed up safely. A synced passkey may not be available from every provider or device.</span>
            </div>
          )}

          {existingPasskeyWallet && (
            <p className="text-xs text-muted-foreground">
              A passkey wallet already exists for this address on this browser. You can retry its encrypted backup without replacing an existing server backup.
            </p>
          )}

          {saved !== null && (
            <div className={`flex items-start gap-2 rounded-xl border p-3 text-xs leading-relaxed ${
              saved ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-100" : "border-amber-500/30 bg-amber-500/10 text-amber-100"
            }`}>
              {saved
                ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />}
              <span>{saved
                ? "Backup confirmed. Use the same synced passkey to restore this wallet on another device."
                : "The wallet is available on this device, but cloud backup was not confirmed. Keep the recovery phrase safe and retry."}</span>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" onClick={close} disabled={busy}>
            {saved ? "Done" : "Cancel"}
          </Button>
          {saved !== true && (
            <Button onClick={() => void setupOrRetry()} disabled={busy || !imported || !address}>
              {busy
                ? <><Loader2 className="h-4 w-4 animate-spin" /> Working…</>
                : existingPasskeyWallet
                  ? <><ShieldCheck className="h-4 w-4" /> Retry encrypted backup</>
                  : <><Fingerprint className="h-4 w-4" /> Set up recovery</>}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
