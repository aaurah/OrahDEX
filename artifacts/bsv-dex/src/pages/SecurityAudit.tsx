import { useEffect } from "react";
import { Link } from "wouter";
import { ArrowLeft, ExternalLink, Shield } from "lucide-react";

/**
 * Security audit — standalone full-screen page.
 *
 * The report itself is a self-contained static document at
 * `public/security-audit.html` (served as /security-audit.html), so it can be
 * read, printed or shared without the app bundle. This page frames it and adds
 * the way back into the app.
 */
const AUDIT_HREF = `${import.meta.env.BASE_URL.replace(/\/$/, "")}/security-audit.html`;

export function SecurityAuditPage() {
  useEffect(() => {
    document.title = "Security Audit — OrahDEX";
  }, []);

  return (
    <div className="h-[100dvh] flex flex-col bg-background text-foreground">
      <header className="flex items-center gap-3 px-4 py-3 border-b border-border/60 bg-card/40 backdrop-blur shrink-0">
        <Link
          href="/home"
          className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          <span className="hidden sm:inline">OrahDEX</span>
        </Link>

        <div className="flex items-center gap-2 mx-auto min-w-0">
          <Shield className="w-4 h-4 text-green-400 shrink-0" />
          <span className="text-sm font-semibold truncate">Security Audit</span>
          <span className="hidden md:inline text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/60">
            3 critical · 8 high
          </span>
        </div>

        <a
          href={AUDIT_HREF}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
        >
          <ExternalLink className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Full page</span>
        </a>
      </header>

      <iframe
        title="OrahDEX Security Audit"
        src={AUDIT_HREF}
        className="flex-1 w-full border-0 bg-background"
      />
    </div>
  );
}
