import { useEffect } from "react";
import { useLocation } from "wouter";

interface PageMeta {
  title: string;
  description: string;
}

const S = " | OrahDEX";

const STATIC: Record<string, PageMeta> = {
  "/": { title: "OrahDEX — Decentralised Wallet-to-Wallet Orderbook Exchange", description: "OrahDEX is a decentralised, non-custodial, wallet-to-wallet orderbook exchange in restricted pilot. Explore Markets, Trade, Exchange swap quotes, P2P, Futures reference and Predict; availability varies by feature." },
  "/home": { title: "OrahDEX — Decentralised Wallet-to-Wallet Orderbook Exchange", description: "OrahDEX is a decentralised, non-custodial, wallet-to-wallet orderbook exchange in restricted pilot. Explore Markets, Trade, Exchange swap quotes, P2P, Futures reference and Predict; availability varies by feature." },
  "/markets": { title: `Markets — Live Crypto Prices & Discovery${S}`, description: "Browse crypto prices, 24h change, volume and charts on OrahDEX. A listed market is discovery and price reference, not a promise the pair is executable today." },
  "/exchange": { title: `Exchange — Swap Quote Comparison${S}`, description: "Compare instant swap quotes across providers for verified EVM pairs including ETH/USDT, ETH/USDC, ETH/DAI and WBTC/ETH. Provider swap execution is gated; check live status before sending funds." },
  "/dex": { title: `DEX Hub — All OrahDEX Tabs${S}`, description: "All OrahDEX tabs in one place: Markets, Trade, Exchange, P2P, Futures reference, Predict, NFT, Staking and Liquidity. Availability varies by feature." },
  "/explorer": { title: `Explorer — Blocks, Assets & Activity${S}`, description: "Explore chain activity, assets and settlement references linked from OrahDEX. Verify network and contract before sending any funds." },
  "/swap": { title: `Swap — Quote Comparison${S}`, description: "Compare swap quotes for verified pairs on OrahDEX Exchange. Swap is instant-quote based and different from orderbook Trade; execution is gated until re-audit." },
  "/bridge": { title: `Bridge — Availability & Routes${S}`, description: "Cross-chain route information on OrahDEX. Bridge execution availability varies; verify exact network, recipient and live status before sending funds." },
  "/p2p": { title: `P2P Trading — Peer-to-Peer Markets${S}`, description: "Peer-to-peer market information and offers where available on OrahDEX. Verify counterparty, payment method, network and live status before sending funds." },
  "/liquidity": { title: `Liquidity — Pools & Availability${S}`, description: "Liquidity pool information on OrahDEX. Providing liquidity carries risk and availability varies; read live pool status before depositing." },
  "/genesis": { title: `Genesis Liquidity — Availability${S}`, description: "Genesis liquidity information on OrahDEX. Availability varies and liquidity provision carries risk; check live status before participating." },
  "/copy": { title: `Copy Trading — Availability${S}`, description: "Copy-trading information on OrahDEX. Past performance does not guarantee future results and availability varies by feature." },
  "/copy-trading": { title: `Copy Trading — Availability${S}`, description: "Copy-trading information on OrahDEX. Past performance does not guarantee future results and availability varies by feature." },
  "/staking": { title: `Staking — Rewards & Availability${S}`, description: "Staking information on OrahDEX. Rewards are not guaranteed, lockups carry risk, and availability varies by asset." },
  "/nft": { title: `NFT — Marketplace & Collections${S}`, description: "Discover NFT collections and marketplace activity on OrahDEX. Verify contract, network and ownership before buying." },
  "/prediction": { title: `Predict — Prediction Markets${S}`, description: "Prediction market tab on OrahDEX. Availability varies, outcomes are uncertain, and you can lose funds; check live rules before participating." },
  "/keeper": { title: `Keeper Program — Fees & Rewards${S}`, description: "OrahDEX Keeper Program information: fee tiers, rewards and eligibility where available." },
  "/sovereign": { title: `Sovereign — Self-Custody Overview${S}`, description: "How OrahDEX approaches self-custody and wallet-to-wallet settlement. Your keys stay in your wallet; feature availability varies." },
  "/status": { title: `Status — Live Feature Availability${S}`, description: "Live OrahDEX status: trading pilot, swap gating, deposits, withdrawals and service health. Check here before trading or sending funds." },
  "/tutorials": { title: `Tutorials — Learn OrahDEX${S}`, description: "Guides for connecting a wallet, reading markets, orderbook Trade versus instant Swap, P2P safety and checking feature availability on OrahDEX." },
  "/portfolio": { title: `Portfolio — My Holdings${S}`, description: "Track your OrahDEX portfolio, balances and history after connecting your wallet." },
  "/wallet": { title: `Wallet — My Crypto Assets${S}`, description: "Manage connected wallet assets on OrahDEX. Deposits and withdrawals availability varies; check live status first." },
  "/settings": { title: `Account Settings${S}`, description: "Manage your OrahDEX preferences, security and notification settings." },
  "/settings/api-keys": { title: `API Keys${S}`, description: "Manage OrahDEX API keys for integrations. Never share secret keys." },
  "/terms": { title: `Terms of Service${S}`, description: "OrahDEX Terms of Service: rights, responsibilities, risks and feature availability." },
  "/privacy": { title: `Privacy Policy${S}`, description: "OrahDEX Privacy Policy: how data is collected, used and protected." },
  "/whitepaper": { title: `White Paper — OrahDEX Protocol${S}`, description: "Read the OrahDEX white paper: wallet-to-wallet orderbook design, settlement, fees and roadmap. Live availability may differ from roadmap features." },
  "/full-audit": { title: `Full Project Audit${S}`, description: "Static full-project audit of the OrahDEX codebase with findings, evidence, impact and fixes." },
  "/escrow-audit": { title: `Trading Escrow & Balance Audit${S}`, description: "Static audit of OrahDEX trading escrow, order funding, matching and settlement." },
  "/support": { title: `Support Center${S}`, description: "Get help with OrahDEX: wallet connection, Trade versus Swap, feature availability, fees and safety. Never share seed phrases or secret keys." },
  "/fees": { title: `Fee Schedule${S}`, description: "OrahDEX fee schedule and how fees apply by feature. Check the live confirmation screen for the exact fee before approving any transaction." },
};

function setMetaTag(name: string, content: string) {
  let el = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute("name", name);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

export function usePageMeta() {
  const [location] = useLocation();

  useEffect(() => {
    const tradeMatch = location.match(/^\/trade\/([^/?]+)/);
    const futuresMatch = location.match(/^\/futures\/([^/?]+)/);
    const portfolioCoinMatch = location.match(/^\/portfolio\/([^/?]+)/);

    let meta: PageMeta;

    if (tradeMatch) {
      const pair = tradeMatch[1].replace(/-/g, "/");
      meta = {
        title: `${pair} Spot Trading${S}`,
        description: pair === "A8/ETH" ? `Restricted A8/ETH wallet-to-wallet orderbook pilot on OrahDEX for allowlisted wallets with caps. Check readiness before placing an order.` : `View ${pair} market and orderbook information on OrahDEX. Trading availability varies by pair; only enabled pilot pairs can place orders.`,
      };
    } else if (futuresMatch) {
      const pair = futuresMatch[1].replace(/-PERP$/, "").replace(/-/g, "/");
      meta = {
        title: `${pair} Perpetual Futures${S}`,
        description: `View external ${pair} perpetual futures references on OrahDEX. Futures order execution is currently disabled.`,
      };
    } else if (portfolioCoinMatch) {
      const coin = portfolioCoinMatch[1].toUpperCase();
      meta = {
        title: `${coin} Wallet — Holdings${S}`,
        description: `View your ${coin} balance, deposits, withdrawals, and portfolio performance on OrahDEX.`,
      };
    } else {
      meta = STATIC[location] ?? STATIC["/"];
    }

    document.title = meta.title;
    setMetaTag("description", meta.description);
    const canonical = `https://orahdex.com${location === "/" ? "/" : location}`;
    let link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!link) { link = document.createElement("link"); link.rel = "canonical"; document.head.appendChild(link); }
    link.href = canonical;
    const setProperty = (property: string, content: string) => {
      let el = document.querySelector<HTMLMetaElement>(`meta[property="${property}"]`);
      if (!el) { el = document.createElement("meta"); el.setAttribute("property", property); document.head.appendChild(el); }
      el.setAttribute("content", content);
    };
    setProperty("og:title", meta.title);
    setProperty("og:description", meta.description);
    setProperty("og:url", canonical);
    setMetaTag("twitter:title", meta.title);
    setMetaTag("twitter:description", meta.description);
  }, [location]);
}
