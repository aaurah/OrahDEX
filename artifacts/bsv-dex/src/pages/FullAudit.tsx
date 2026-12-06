import { ArrowLeft, ExternalLink, Shield } from "lucide-react";
import { useLocation } from "wouter";
import { useSEO } from "@/hooks/useSEO";

/**
 * Full-project audit — static report rendered from /full-audit.html.
 * The document is served by the API server / static host before the SPA
 * fallback, so the iframe resolves in dev and in the Cloudflare build.
 */
export function FullAudit() {
  useSEO({
    title: "OrahDEX — Full Project Audit",
    description:
      "Static full-project audit of OrahDEX at Main cfb9d1f plus the working tree: 1 critical, 4 high, 5 medium and 7 low findings with evidence, impact and fixes across the API server, the contracts and CI, with the trading escrow and ledger path re-reviewed.",
    keywords:
      "OrahDEX audit, security review, escrow, HTLC, withdrawal authorization, API keys, SSRF, smart contracts, ledger settlement",
  });
  const [, navigate] = useLocation();

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <div className="sticky top-0 z-10 bg-background/95 backdrop-blur border-b border-border">
        <div className="max-w-5xl mx-auto px-4 h-14 flex items-center gap-3">
          <button
            onClick={() => navigate(-1 as any)}
            className="p-2 rounded-xl hover:bg-white/5 text-muted-foreground hover:text-foreground transition-all"
            aria-label="Back"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-2 min-w-0">
            <Shield className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="font-bold text-sm truncate">Full project audit</span>
          </div>
          <span className="ml-auto hidden sm:inline text-xs text-muted-foreground whitespace-nowrap">
            1 critical · 4 high · 5 medium · 7 low
          </span>
          <a
            href="/full-audit.html"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 text-xs font-semibold text-amber-400 hover:text-amber-300 transition-colors whitespace-nowrap"
          >
            Full page
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>

      <iframe
        src="/full-audit.html"
        title="OrahDEX full project audit"
        className="w-full flex-1 border-0 bg-background"
        style={{ height: "calc(100dvh - 56px)" }}
      />
    </div>
  );
}
