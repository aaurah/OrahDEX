import { useEffect, useState } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  fetchTransakConfig,
  submitTransakCheckout,
  validateClientTransakPurchase,
  type TransakConfigStatus,
  type TransakPurchase,
} from "@/lib/transakCheckout";

interface Props {
  purchase: TransakPurchase;
  label?: string;
  className?: string;
  disabled?: boolean;
  testId?: string;
}

export function TransakCheckoutAction({
  purchase,
  label = `Continue to Transak`,
  className,
  disabled = false,
  testId = "button-transak-checkout",
}: Props) {
  const [config, setConfig] = useState<TransakConfigStatus | null>(null);
  const [configError, setConfigError] = useState("");
  const [popupError, setPopupError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    fetchTransakConfig()
      .then(value => { if (active) setConfig(value); })
      .catch(error => { if (active) setConfigError(error instanceof Error ? error.message : "Transak setup could not be checked."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const purchaseError = validateClientTransakPurchase(purchase);
  const isUnavailable = !config?.configured || !config?.domainMatches;
  const actionDisabled = disabled || loading || Boolean(configError) || isUnavailable || Boolean(purchaseError);

  function startCheckout() {
    setPopupError("");
    if (!submitTransakCheckout(purchase)) {
      setPopupError("Allow pop-ups for OrahDEX to open the Transak checkout.");
    }
  }

  let statusMessage = "";
  if (loading) statusMessage = "Checking Transak setup…";
  else if (configError) statusMessage = configError;
  else if (purchaseError) statusMessage = purchaseError;
  else if (!config?.configured) statusMessage = "Transak checkout is not configured. Ask an administrator to add the API key and secret.";
  else if (!config.domainMatches) {
    statusMessage = `This website does not match the approved Transak domain${config.referrerDomain ? ` (${config.referrerDomain})` : ""}. Ask an administrator to check Transak setup.`;
  }

  return (
    <div className="space-y-2">
      <button
        type="button"
        disabled={actionDisabled}
        onClick={startCheckout}
        data-testid={testId}
        className={cn(
          "flex w-full items-center justify-center gap-2 rounded-xl border border-orange-400/30 bg-orange-500/15 px-4 py-3.5 font-bold text-orange-200 transition-colors hover:bg-orange-500/25 disabled:cursor-not-allowed disabled:opacity-50",
          className,
        )}
      >
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
        {loading ? "Checking Transak…" : label}
      </button>
      {(statusMessage || popupError) && (
        <p className="text-xs leading-relaxed text-amber-300" role="status" data-testid="status-transak-checkout">
          {popupError || statusMessage}
        </p>
      )}
    </div>
  );
}
