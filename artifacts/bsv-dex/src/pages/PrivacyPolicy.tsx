import { ArrowLeft, Shield, Eye, Database, Globe, Lock, Mail, RefreshCw, FileText } from "lucide-react";
import { useLocation } from "wouter";
import { OrahInline } from "@/components/BrandLogo";

const REVISION_DATE = "29 December 2026";
const COMPANY = "OrahDEX";
const DOMAIN = "orahdex.com";
const CONTACT = "privacy@orahdex.com";

function Section({ title, icon: Icon, children }: { title: string; icon?: any; children: React.ReactNode }) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2.5 pt-2">
        {Icon && <Icon className="w-4 h-4 text-primary shrink-0" />}
        <h2 className="text-base font-bold text-foreground">{title}</h2>
      </div>
      <div className="space-y-2 text-sm text-muted-foreground leading-relaxed pl-6">{children}</div>
    </div>
  );
}

function Sub({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5 pt-1">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      <div className="space-y-1.5 text-sm text-muted-foreground leading-relaxed">{children}</div>
    </div>
  );
}

export function PrivacyPolicy() {
  const [, navigate] = useLocation();

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Header */}
      <div className="sticky top-0 z-10 bg-background/95 backdrop-blur border-b border-border">
        <div className="max-w-3xl mx-auto px-4 h-14 flex items-center gap-3">
          <button
            onClick={() => navigate(-1 as any)}
            className="p-2 rounded-xl hover:bg-white/5 text-muted-foreground hover:text-foreground transition-all"
            aria-label="Go back"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-2">
            <Shield className="w-4 h-4 text-primary" />
            <span className="font-bold text-sm">Privacy Policy</span>
          </div>
          <span className="ml-auto text-xs text-muted-foreground">Draft under review · Revised: {REVISION_DATE}</span>
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 py-8 pb-24 space-y-8">
        {/* Hero */}
        <div className="text-center space-y-3 pb-4 border-b border-border">
          <OrahInline className="text-2xl justify-center" />
          <h1 className="text-2xl font-black">Privacy Notice: Draft Under Review</h1>
          <p className="text-sm text-muted-foreground max-w-xl mx-auto leading-relaxed">
            This notice describes categories of information that may be processed through OrahDEX.
          </p>
          <p className="text-sm text-muted-foreground max-w-xl mx-auto leading-relaxed">
            The operator's legal identity, active service-provider inventory, data-retention arrangements and applicable privacy obligations require further verification.
          </p>
          <p className="text-sm text-muted-foreground max-w-xl mx-auto leading-relaxed">
            This draft has not been approved as a final privacy notice.
          </p>
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-green-400/10 border border-green-400/20 text-green-400 text-xs font-semibold">
            <Lock className="w-3.5 h-3.5" />
            Wallet-connected trading · public blockchain data
          </div>
        </div>

        <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-sm text-amber-200">
          <p className="font-semibold">Draft for review — not legal advice.</p>
          <p className="mt-1 text-amber-100/80">
            The registered operator name, country, and address have not been provided. Add and verify those details, the active service providers, and actual retention settings before treating this as a final public notice. Worldwide access does not remove legal requirements that may apply to the operator or to you.
          </p>
        </div>

        <Section title="1. About this service" icon={Shield}>
          <p>
            {COMPANY} is the brand for a wallet-connected cryptocurrency trading platform at <span className="font-mono text-primary">{DOMAIN}</span>. The legal name and location of the person or entity operating the service have not been supplied; this notice must be updated with those details before publication as a final policy.
          </p>
          <p>
            Some wallet-connected features may be used without creating an {COMPANY} account. This does not mean every feature or independent provider is available without separate registration, identity checks, or other requirements. Availability and legal obligations depend on the feature and the jurisdictions involved.
          </p>
        </Section>

        <Section title="2. Information that may be processed" icon={Database}>
          <Sub title="Wallet, order, and transaction information">
            <p>
              When you connect a wallet or use the orderbook, the platform may process public wallet addresses, signed authorization data, order details (such as pair, side, price, amount, and status), and transaction identifiers needed to display, match, cancel, settle, or support an order. Order and wallet data can be linkable to you even when you do not provide your name.
            </p>
          </Sub>
          <Sub title="Technical and usage information">
            <p>
              The website, API, hosting, and security services may process technical request data such as IP address, browser or device details, request time, and the page or API route accessed. This can be used to deliver the service, troubleshoot failures, protect systems, and investigate abuse. Exact logging and deletion periods depend on the active infrastructure configuration and are not stated here as fixed guarantees.
            </p>
          </Sub>
          <Sub title="Information you choose to send">
            <p>
              If you contact support, submit feedback, or use an optional feature that requests contact details, the information you include may be processed to respond and operate that feature. Do not send recovery phrases, private keys, passwords, or payment-card details to support.
            </p>
          </Sub>
          <Sub title="Browser storage and optional wallet features">
            <p>
              The app may store preferences, wallet connection state, and some locally displayed history in your browser. If you connect HandCash, its auth token and profile/balance details are stored in your browser storage and the token is sent to the service to fetch your HandCash profile and balance from HandCash; disconnecting removes the locally stored token. Support-ticket access links sent by email contain a secret capability token — anyone with the link can read that ticket, so keep it private. If you choose the passkey-wallet backup feature, an encrypted wallet backup may be sent to the service for recovery; the feature is designed to encrypt it on your device. Your wallet provider and device ecosystem may also process passkey or wallet data under their own policies.
            </p>
          </Sub>
        </Section>

        <Section title="3. Public blockchains and custody" icon={Lock}>
          <p>
            Blockchain transactions and smart-contract events are public and generally permanent. Network validators, RPC services, explorers, and other blockchain participants can receive or observe addresses, transaction data, and network requests. {COMPANY} cannot remove or edit data already written to a public blockchain.
          </p>
          <p>
            In direct wallet-to-wallet trading flows, you authorize transactions with your wallet; the platform does not need your wallet password, recovery phrase, or private key to process a wallet signature. Some trades can use smart-contract escrow, which may lock assets in a contract temporarily. Internal-wallet features are service-managed: keys for those wallets are generated and held by the service (encrypted at rest) rather than solely by you, so those features are not direct wallet-to-wallet. Other features or third-party routes can also have different fund flows. Review the selected route, wallet prompt, contract, and provider terms before signing; this policy does not promise that every feature has the same custody model.
          </p>
        </Section>

        <Section title="4. Why information is used" icon={Eye}>
          <ul className="list-disc list-inside space-y-1.5 ml-1">
            <li>To display markets and orders and operate requested wallet-connected features.</li>
            <li>To relay order and transaction information to the relevant blockchain, wallet, API, or provider.</li>
            <li>To maintain service reliability, prevent abuse, and investigate security incidents.</li>
            <li>To respond to support requests and communicate important service changes.</li>
            <li>To comply with a legal request where the operator is legally required to do so.</li>
          </ul>
          <p>
            This draft does not claim that {COMPANY} performs identity verification or stores identity documents for every wallet-to-wallet trade. A provider may request identity or payment information for its own service.
          </p>
        </Section>

        <Section title="5. Services that may receive information" icon={Globe}>
          <p>
            Depending on the feature you use, information may be sent to or received from:
          </p>
          <ul className="list-disc list-inside space-y-1.5 ml-1">
            <li>Wallet software and wallet-connection services you select.</li>
            <li>Public blockchains, validators, RPC endpoints, and market-data services needed to load or submit transactions.</li>
            <li>Hosting, API, database, security, and support infrastructure used to operate the website.</li>
            <li>Independent swap, bridge, fiat on-ramp, or other providers when you choose their route. Those providers control their own collection and use, and may request account, identity, contact, or payment information directly.</li>
          </ul>
          <p>
            The specific providers can change. Review the provider name and its privacy notice before proceeding. {COMPANY} does not control the privacy practices of independent wallets, blockchains, or providers.
          </p>
          <Sub title="Third-party services and international processing">
            <p>OrahDEX may use infrastructure, wallet-connection, blockchain-access, security and support providers.</p>
            <p>The active providers, categories of personal information disclosed to them, processing locations and applicable international-transfer arrangements must be verified before this notice is finalised.</p>
            <p>Independent providers may apply their own privacy notices and identity-verification requirements.</p>
          </Sub>
        </Section>

        <Section title="6. Cookies and local storage">
          <p>
            The app uses browser storage for settings and functionality such as wallet connection preferences and locally displayed history. Hosting, security, wallet, and provider services may use their own cookies or similar technologies. You can manage browser storage and cookies in your browser, but clearing them may disconnect a wallet or remove locally stored preferences and history. This notice does not claim that optional analytics or advertising cookies are active.
          </p>
        </Section>

        <Section title="7. Retention and deletion" icon={Database}>
          <p>OrahDEX may retain off-chain information for service operation, security, support, transaction reconciliation and applicable legal requirements.</p>
          <p>Retention periods vary by information category and processing system. The operator must verify and document those periods before this notice is finalised.</p>
          <p>Deleting information from a browser does not necessarily delete corresponding server records.</p>
          <p>Information recorded on a public blockchain may remain permanently accessible.</p>
          <p>Requests concerning personal information will be assessed according to applicable law and verified record-retention requirements.</p>
        </Section>

        <Section title="8. Security" icon={Shield}>
          <p>
            The service uses technical and operational safeguards intended to protect information. No internet service or storage method can be guaranteed completely secure. Keep your device and wallet secure, verify transaction details before signing, and never share your recovery phrase or private key.
          </p>
        </Section>

        <Section title="9. International use and legal rights" icon={Globe}>
          <p>
            The website may be accessible from multiple countries, but access does not mean the service is licensed, available, or lawful in every location. Privacy rights, permitted uses, and any registration or identity requirements depend on applicable law and the feature or provider used. Where required, you may also contact your local privacy regulator.
          </p>
        </Section>

        <Section title="10. Children and policy updates" icon={RefreshCw}>
          <p>
            The platform is not intended for people under 18. If you believe a child has provided personal information, contact us so the request can be reviewed.
          </p>
          <p>
            This notice may change as the service, providers, or applicable requirements change. The updated version and date will be posted on this page. Material changes may also be announced through the platform where appropriate.
          </p>
        </Section>

        {/* Contact */}
        <div className="mt-8 p-5 bg-card border border-border rounded-2xl space-y-2">
          <div className="flex items-center gap-2 mb-2">
            <Mail className="w-4 h-4 text-primary" />
            <p className="font-semibold text-sm">Contact & Data Requests</p>
          </div>
          <p className="text-sm text-muted-foreground">
            For privacy questions or requests, contact{" "}
            <a href={`mailto:${CONTACT}`} className="text-primary hover:underline font-mono">{CONTACT}</a>.
          </p>
          <p className="text-xs text-muted-foreground/70 pt-1">
            Last updated: {REVISION_DATE} · Draft pending operator, provider, and retention details.
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-4 border-t border-border pt-5 text-sm">
          <button onClick={() => navigate("/settings")} className="inline-flex items-center gap-2 text-primary hover:underline">
            <ArrowLeft className="h-4 w-4" /> Settings
          </button>
          <button onClick={() => navigate("/terms")} className="inline-flex items-center gap-2 text-primary hover:underline">
            <FileText className="h-4 w-4" /> Terms of Service
          </button>
        </div>
      </div>
    </div>
  );
}

function Scale(props: any) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" {...props}><path d="M12 3v18M3 9l9-6 9 6M3 15l9 6 9-6"/></svg>;
}
