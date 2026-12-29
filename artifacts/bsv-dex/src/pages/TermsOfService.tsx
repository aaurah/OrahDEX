import { ArrowLeft, FileText, AlertTriangle, Shield, Scale, Globe, Ban, RefreshCw } from "lucide-react";
import { useLocation } from "wouter";
import { OrahInline } from "@/components/BrandLogo";

const REVISION_DATE = "29 December 2026";
const COMPANY = "OrahDEX";
const DOMAIN = "orahdex.com";
const CONTACT = "legal@orahdex.com";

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

export function TermsOfService() {
  const [, navigate] = useLocation();

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Header */}
      <div className="sticky top-0 z-10 bg-background/95 backdrop-blur border-b border-border">
        <div className="max-w-3xl mx-auto px-4 h-14 flex items-center gap-3">
          <button
            onClick={() => navigate(-1 as any)}
            className="p-2 rounded-xl hover:bg-white/5 text-muted-foreground hover:text-foreground transition-all"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-2">
            <FileText className="w-4 h-4 text-primary" />
            <span className="font-bold text-sm">Terms of Service</span>
          </div>
          <span className="ml-auto text-xs text-muted-foreground">Draft · Updated: {REVISION_DATE}</span>
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 py-8 pb-24 space-y-8">
        {/* Hero */}
        <div className="text-center space-y-3 pb-4 border-b border-border">
          <OrahInline className="text-2xl justify-center" />
          <h1 className="text-2xl font-black">Terms of Service</h1>
          <p className="text-sm text-muted-foreground max-w-xl mx-auto leading-relaxed">
            These draft Terms describe use of the {COMPANY} wallet-connected cryptocurrency platform at <span className="text-primary font-mono">{DOMAIN}</span>.
            The operator's registered legal name and jurisdiction have not yet been supplied.
          </p>
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-amber-400/10 border border-amber-400/20 text-amber-400 text-xs font-semibold">
            <AlertTriangle className="w-3.5 h-3.5" />
            Draft for review — not legal advice. Digital-asset trading involves significant risk.
          </div>
        </div>

        <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-sm text-amber-200">
          <p className="font-semibold">Not ready as final public terms.</p>
          <p className="mt-1 text-amber-100/80">
            The registered operator name, country, address, and governing law were not provided. Worldwide access does not mean the service is licensed or lawful everywhere, or that no registration or other legal duties apply. Complete these details and obtain qualified legal review before relying on or publishing this draft.
          </p>
        </div>

        {/* 1. Acceptance */}
        <Section title="1. Acceptance of Terms" icon={Scale}>
          <p>
            By accessing or using {COMPANY} (the "Platform"), you confirm that you are at least 18 years old (or the age of majority where you live, if higher), have capacity to use the Platform, and will comply with laws that apply to you. Whether use of these Terms forms an agreement depends on applicable law.
          </p>
          <p>
            If you do not agree with these Terms, do not use the Platform. The operator may update these Terms by posting a new version. Any legal effect of continued use after an update depends on applicable law.
          </p>
        </Section>

        {/* 2. Nature of the Platform */}
        <Section title="2. Nature of the Platform" icon={Globe}>
          <p>
            {COMPANY} provides a website and software interfaces for cryptocurrency markets and wallet-connected features. The peer-to-peer orderbook is intended to let users submit orders and interact with counterparties; not every product area or route is necessarily peer-to-peer, on-chain, or available on every network.
          </p>
          <ul className="list-disc list-inside space-y-1.5 ml-1">
            <li>Some wallet-connected routes use transactions authorized by your wallet. The wallet prompt and selected route determine what you are approving.</li>
            <li>Some orders may use a smart contract or other escrow mechanism that can lock assets until settlement, cancellation, or contract rules release them.</li>
            <li>Other features may use service-managed systems or independent providers and can have different funding, custody, and settlement behavior. In particular, internal-wallet features are service-managed: wallet keys for those features are generated and held by the service rather than solely by you. Do not assume every feature is direct wallet-to-wallet or non-custodial.</li>
            <li>A market listing, quote, or open order does not guarantee a counterparty, fill, exchange rate, or settlement.</li>
            <li>Blockchain transactions may be irreversible once confirmed. {COMPANY} cannot promise that a lost key, mistaken transfer, or failed third-party transaction can be recovered.</li>
          </ul>
          <p>Never provide a recovery phrase or private key to {COMPANY} or enter it into a support request. Do not send funds to an address unless the selected feature clearly displays and explains the required transaction.</p>
          <Sub title="Feature availability and controlled pilot">
            <p>OrahDEX operates under feature-specific safety restrictions.</p>
            <p>The presence of a trading interface, market listing, quote, wallet connection or smart-contract integration does not mean that live financial execution is available.</p>
            <p>Spot trading is subject to separate technical, security and operator approval requirements. Other financial features may be disabled.</p>
            <p>Users must not transfer funds or sign transactions solely because an interface displays a potential trading route.</p>
          </Sub>
        </Section>

        {/* 3. Eligibility */}
        <Section title="3. Eligibility and Prohibited Persons" icon={Ban}>
          <Sub title="3.1 Age and Legal Capacity">
            <p>You must be at least 18 years old (or the higher age of majority where you live) and legally able to use the Platform.</p>
          </Sub>
          <Sub title="3.2 Prohibited Jurisdictions">
            <p>
              You may not use a feature where doing so would violate laws or restrictions that apply to you or the operator. The operator has not provided a complete list of supported or restricted jurisdictions. Global website access is not a representation that every service is lawful or available in every location.
            </p>
            <p>
              Technical location checks, if present, may be incomplete and are not legal advice. You are responsible for checking your eligibility before using a feature.
            </p>
          </Sub>
          <Sub title="3.3 Sanctioned Persons">
            <p>Do not use the Platform where a sanctions restriction or other legal prohibition applicable to you or the operator bars that use.</p>
          </Sub>
        </Section>

        {/* 4. Cryptocurrency Risk */}
        <Section title="4. Risk Disclosures and Cryptocurrency Warning" icon={AlertTriangle}>
          <p className="font-semibold text-foreground">
            TRADING CRYPTOCURRENCY CARRIES EXTREME RISK. YOU MAY LOSE ALL OF YOUR INVESTED CAPITAL.
          </p>
          <ul className="list-disc list-inside space-y-1.5 ml-1">
            <li><span className="font-medium text-foreground">Market Risk:</span> Cryptocurrency prices are highly volatile and can move sharply in short timeframes due to market conditions, regulatory announcements, technology failures, or speculative activity.</li>
            <li><span className="font-medium text-foreground">Leverage Risk:</span> Futures and margin trading amplify both gains and losses. You may lose more than your initial deposit and be subject to liquidation.</li>
            <li><span className="font-medium text-foreground">Smart Contract Risk:</span> Bugs or exploits may result in loss of funds. Do not assume a contract has been independently audited unless a current audit is published for the exact deployed contract and version; an audit is not a guarantee.</li>
            <li><span className="font-medium text-foreground">Escrow and Settlement Risk:</span> Contract escrow, relayers, wallet software, API services, or internal systems can fail or behave differently by route. Funds may be locked while contract or network conditions are pending.</li>
            <li><span className="font-medium text-foreground">Liquidity Risk:</span> Thin order books may result in significant slippage. AMM pools are subject to impermanent loss.</li>
            <li><span className="font-medium text-foreground">Regulatory Risk:</span> Cryptocurrency regulation is rapidly evolving. Changes in laws may adversely affect the value of your assets or your ability to use the Platform.</li>
            <li><span className="font-medium text-foreground">Technology Risk:</span> Network outages, protocol upgrades, or 51% attacks on underlying blockchains may disrupt trading.</li>
            <li><span className="font-medium text-foreground">Key Loss Risk:</span> For self-custody wallets, loss of your private key or recovery phrase can mean permanent, irreversible loss of funds and {COMPANY} cannot recover them. Separate service-managed internal-wallet or encrypted passkey-backup features, where available, have different recovery and custody behaviour and must not be assumed to be self-custody; review the feature description before funding them.</li>
          </ul>
          <p>
            Nothing on the Platform constitutes financial, investment, legal, or tax advice. You should consult qualified professionals before making any investment decisions. Past performance of any cryptocurrency or trading pair is not indicative of future results.
          </p>
        </Section>

        {/* 5. User Obligations */}
        <Section title="5. User Obligations and Prohibited Conduct" icon={Shield}>
          <Sub title="5.1 Lawful Use">
            <p>You agree to use the Platform solely for lawful purposes and in compliance with all applicable laws, including but not limited to anti-money laundering (AML), counter-terrorism financing (CTF), tax, and securities laws in your jurisdiction.</p>
          </Sub>
          <Sub title="5.2 Prohibited Activities">
            <p>You must not:</p>
            <ul className="list-disc list-inside space-y-1 ml-1">
              <li>Use the Platform to launder money, finance terrorism, or engage in any activity prohibited under AML/CTF laws.</li>
              <li>Manipulate markets, including wash trading, spoofing, layering, or front-running.</li>
              <li>Attempt to reverse-engineer, hack, or exploit the Platform, smart contracts, or API.</li>
            <li>Use automated access except through a documented API or other method the operator permits, and do not evade rate limits or security controls.</li>
            <li>Circumvent access restrictions or use the Platform where you are not eligible.</li>
              <li>Impersonate {COMPANY} or any other person or entity.</li>
              <li>Use the Platform to trade assets that are securities without appropriate licensing.</li>
            </ul>
          </Sub>
          <Sub title="5.3 Identity verification and financial crime compliance">
            <p>Connecting a wallet does not establish eligibility to use a financial service.</p>
            <p>Depending on the feature, provider, jurisdiction and applicable legal requirements, users may be required to complete identity verification or provide additional information.</p>
            <p>OrahDEX does not guarantee that any financial service is available without KYC, AML/CTF checks, registration or other legally required controls.</p>
            <p>The operator must determine and satisfy its applicable regulatory obligations before enabling regulated services.</p>
          </Sub>
        </Section>

        {/* 6. Fees */}
        <Section title="6. Fees and Charges">
          <p>
            Fees, spreads, network costs, contract charges, and provider charges vary by route and may change. Before signing or confirming, review the current quote, fee breakdown, wallet prompt, and provider terms. A displayed estimate is not a guarantee of the final amount.
          </p>
          <p>
            You are responsible for applicable network fees and any charges disclosed by a selected provider or route.
          </p>
          <p>Network transactions may not be reversible. Whether a platform or provider charge can be refunded depends on the applicable route, its terms, and mandatory law.</p>
        </Section>

        {/* 7. Intellectual Property */}
        <Section title="7. Intellectual Property">
          <p>
            All intellectual property rights in the Platform, including but not limited to software, design, trademarks, logos, and content, are owned by or licensed to {COMPANY}. You are granted a limited, non-exclusive, non-transferable, revocable licence to access and use the Platform solely for your personal, non-commercial use.
          </p>
          <p>You may not reproduce, distribute, modify, create derivative works of, or exploit any Platform content without express written permission from {COMPANY}.</p>
        </Section>

        {/* 8. Limitation of Liability */}
        <Section title="8. Disclaimers and Limitation of Liability">
          <p className="font-semibold text-foreground">
            THE PLATFORM IS PROVIDED "AS IS" AND "AS AVAILABLE" WITHOUT WARRANTIES OF ANY KIND, EXPRESS OR IMPLIED.
          </p>
          <p>
            TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, {COMPANY.toUpperCase()} AND ITS AFFILIATES, DIRECTORS, EMPLOYEES, AND SERVICE PROVIDERS SHALL NOT BE LIABLE FOR ANY:
          </p>
          <ul className="list-disc list-inside space-y-1 ml-1">
            <li>Direct, indirect, incidental, special, consequential, or exemplary damages.</li>
            <li>Loss of cryptocurrency, digital assets, profits, data, or goodwill.</li>
            <li>Losses arising from smart contract bugs, blockchain network failures, or third-party hacks.</li>
            <li>Losses from your reliance on any information, content, or data on the Platform.</li>
          </ul>
          <p>
            Nothing in this draft is intended to exclude or limit liability or consumer rights where applicable law does not permit that exclusion or limitation. Any lawful liability cap or dispute term must be completed by the operator after jurisdiction-specific legal review.
          </p>
        </Section>

        {/* 9. Indemnification */}
        <Section title="9. Indemnification">
          <p>
            To the extent permitted by applicable law, you are responsible for losses or claims caused by your unlawful use of the Platform, violation of these Terms, or infringement of another person's rights. This draft does not create an indemnity that overrides mandatory consumer protections.
          </p>
        </Section>

        {/* 10. Termination */}
        <Section title="10. Termination and Suspension">
          <p>
            The operator may limit or suspend website or feature access for security, maintenance, suspected abuse, legal requirements, or operational reasons, subject to applicable law.
          </p>
          <p>
            Website access and on-chain state are different. A website restriction does not itself change a confirmed blockchain transaction, but the operator cannot guarantee that a contract, asset, or recovery path will remain accessible through another interface.
          </p>
        </Section>

        {/* 11. Governing Law */}
        <Section title="11. Governing Law and Dispute Resolution" icon={Scale}>
          <p>
            The operator has not supplied its legal entity, registered location, governing law, or courts for disputes. These terms must be completed with the correct jurisdiction-specific provisions before publication.
          </p>
          <p>
            Nothing in this draft selects an arbitration forum or waives a right to bring a claim. Any dispute process must comply with applicable law and be reviewed by qualified counsel.
          </p>
        </Section>

        {/* 12. General */}
        <Section title="12. General Provisions" icon={RefreshCw}>
          <p><span className="font-medium text-foreground">Entire Agreement:</span> These Terms, together with the Privacy Policy and any additional terms for specific features, constitute the entire agreement between you and {COMPANY} regarding the Platform.</p>
          <p><span className="font-medium text-foreground">Severability:</span> If any provision of these Terms is held invalid or unenforceable, the remaining provisions shall remain in full force and effect.</p>
          <p><span className="font-medium text-foreground">No Waiver:</span> Failure by {COMPANY} to enforce any right or provision of these Terms shall not constitute a waiver of such right or provision.</p>
          <p><span className="font-medium text-foreground">Assignment:</span> You may not assign or transfer your rights under these Terms without {COMPANY}'s written consent. {COMPANY} may freely assign these Terms.</p>
          <Sub title="Updates">
            <p>OrahDEX may publish updated Terms.</p>
            <p>Where required by applicable law, users will receive appropriate notice or be asked to provide additional consent.</p>
            <p>The legal effect of continued use following an update depends on applicable law and the circumstances of the change.</p>
          </Sub>
        </Section>

        {/* Contact */}
        <div className="mt-8 p-5 bg-card border border-border rounded-2xl space-y-2">
          <div className="flex items-center gap-2 mb-2">
            <AlertTriangle className="w-4 h-4 text-primary" />
            <p className="font-semibold text-sm">Contact & related policy</p>
          </div>
          <p className="text-sm text-muted-foreground">
            For questions about these draft Terms, contact{" "}
            <a href={`mailto:${CONTACT}`} className="text-primary hover:underline font-mono">{CONTACT}</a>
            {" "}or visit <span className="font-mono text-primary">{DOMAIN}</span>.
          </p>
          <p className="text-sm text-muted-foreground">
            Read the <button onClick={() => navigate("/privacy")} className="text-primary hover:underline">Privacy Policy</button>.
          </p>
          <p className="text-xs text-muted-foreground/70">
            Last updated: {REVISION_DATE} · Draft pending operator and jurisdiction details.
          </p>
        </div>
      </div>
    </div>
  );
}
