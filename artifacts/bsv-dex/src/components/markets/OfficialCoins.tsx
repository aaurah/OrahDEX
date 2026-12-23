import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { API_BASE } from "@/lib/api";

/**
 * OfficialCoins — display-only listing of the official OrahDEX coins
 * (Solana mint + Base/Zora creator, content and tag coins), served by
 * GET /api/tokens/official.
 *
 * These are separate assets per chain/contract, linked out to Zora /
 * explorers. They are NOT tradable, depositable or creditable on
 * OrahDEX, and no order controls are rendered for them.
 */

interface OfficialCoin {
  id: string;
  chain: "solana" | "base";
  chainId: number | null;
  address: string;
  name: string;
  symbol: string;
  type: "mint" | "creator" | "content" | "tag";
  profile: string | null;
  explorerUrl: string;
  externalTradeUrl: string | null;
  displayOnly: true;
  tradableOnOrahdex: false;
}

const TYPE_LABEL: Record<OfficialCoin["type"], string> = {
  mint: "Solana mint",
  creator: "Zora creator coin",
  content: "Zora content coin",
  tag: "Zora tag coin",
};

function shortAddress(address: string): string {
  return address.length > 14
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}

export function OfficialCoins() {
  const [coins, setCoins] = useState<OfficialCoin[]>([]);
  const [disclaimer, setDisclaimer] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/tokens/official`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        // Only ever render entries the API marks display-only/non-tradable.
        const safe = (data.coins ?? []).filter(
          (c: OfficialCoin) => c.displayOnly === true && c.tradableOnOrahdex === false,
        );
        setCoins(safe);
        setDisclaimer(typeof data.disclaimer === "string" ? data.disclaimer : "");
      })
      .catch(() => { /* section simply stays hidden if the API is down */ });
    return () => { cancelled = true; };
  }, []);

  if (coins.length === 0) return null;

  return (
    <section
      className="mx-3 md:mx-5 mt-3 overflow-hidden rounded-2xl border border-primary/30 bg-card/60"
      aria-label="Official OrahDEX coins"
      data-testid="official-coins"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border/50 px-4 py-3">
        <h3 className="text-sm font-bold text-foreground">Official OrahDEX coins</h3>
        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-primary">
          External only
        </span>
        <span className="text-[11px] text-muted-foreground">
          Not tradable or depositable on OrahDEX yet — trade on the linked venue.
        </span>
      </div>
      <div className="grid gap-px bg-border/30 sm:grid-cols-2 xl:grid-cols-3">
        {coins.map((coin) => (
          <div key={coin.id} className="bg-card px-4 py-3" data-testid="official-coin">
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate text-sm font-bold text-foreground">
                {coin.name}
                <span className="ml-1.5 text-xs font-semibold text-muted-foreground">
                  ${coin.symbol}
                </span>
              </span>
              <span className="shrink-0 text-[10px] font-bold uppercase tracking-wide text-muted-foreground">
                {coin.chain === "base" ? "Base" : "Solana"}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {TYPE_LABEL[coin.type]}
              {coin.profile ? ` · ${coin.profile}` : ""}
            </p>
            <p
              className="mt-1 truncate font-mono text-[11px] text-muted-foreground"
              title={coin.address}
            >
              {shortAddress(coin.address)}
            </p>
            <div className="mt-2 flex flex-wrap gap-2 text-[11px] font-semibold">
              {coin.externalTradeUrl && (
                <a
                  href={coin.externalTradeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-primary/10 px-2 py-1 text-primary hover:bg-primary/15"
                >
                  Trade on Zora <ExternalLink className="h-3 w-3" />
                </a>
              )}
              {coin.chain === "base" && (
                <button
                  type="button"
                  disabled
                  title="Swap routing on OrahDEX is gated off pending audit"
                  className="inline-flex cursor-not-allowed items-center gap-1 rounded-lg bg-secondary/60 px-2 py-1 text-muted-foreground opacity-60"
                >
                  Swap on OrahDEX — gated off
                </button>
              )}
              <a
                href={coin.explorerUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-lg bg-secondary/60 px-2 py-1 text-muted-foreground hover:text-foreground"
              >
                {coin.chain === "base" ? "BaseScan" : "Solscan"}
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          </div>
        ))}
      </div>
      {disclaimer && (
        <p className="border-t border-border/50 px-4 py-2 text-[11px] text-muted-foreground">
          {disclaimer}
        </p>
      )}
    </section>
  );
}
