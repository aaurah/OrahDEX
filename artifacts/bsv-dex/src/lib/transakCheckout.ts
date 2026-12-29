export interface TransakConfigStatus {
  configured: boolean;
  environment: "STAGING" | "PRODUCTION";
  referrerDomain: string | null;
  domainMatches: boolean;
  error?: string;
}

export interface TransakPurchase {
  asset: string;
  fiat: string;
  amount: string | number;
  address: string;
  paymentMethod: "card" | "google";
}

const ASSET_NETWORKS: Record<string, string> = {
  BTC: "Bitcoin",
  ETH: "Ethereum",
  SOL: "Solana",
  XRP: "XRP Ledger",
  BNB: "BNB Chain",
  ADA: "Cardano",
  DOGE: "Dogecoin",
  AVAX: "Avalanche",
  MATIC: "Polygon",
  LINK: "Ethereum",
  DOT: "Polkadot",
  UNI: "Ethereum",
  ATOM: "Cosmos",
  LTC: "Litecoin",
  BCH: "Bitcoin Cash",
  NEAR: "NEAR Protocol",
  ARB: "Arbitrum",
  OP: "Optimism",
  APT: "Aptos",
  SUI: "Sui",
  INJ: "Injective",
};

function hasValidAddressFormat(asset: string, address: string): boolean {
  if (typeof address !== "string" || address.length === 0 || address.length > 128) return false;
  switch (asset) {
    case "BTC":
      return /^(bc1[a-z0-9]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/i.test(address);
    case "ETH":
    case "BNB":
    case "AVAX":
    case "MATIC":
    case "LINK":
    case "UNI":
    case "ARB":
    case "OP":
      return /^0x[a-fA-F0-9]{40}$/.test(address);
    case "SOL":
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
    case "XRP":
      return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address);
    case "ADA":
      return /^addr1[a-z0-9]{20,100}$/.test(address);
    case "DOGE":
      return /^[D9][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
    case "DOT":
      return /^[1-9A-HJ-NP-Za-km-z]{47,49}$/.test(address);
    case "ATOM":
      return /^cosmos1[a-z0-9]{20,60}$/.test(address);
    case "LTC":
      return /^(ltc1[a-z0-9]{11,87}|[LM3][1-9A-HJ-NP-Za-km-z]{25,34})$/i.test(address);
    case "BCH":
      return /^(bitcoincash:)?[qp][a-z0-9]{40,70}$/.test(address) ||
        /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
    case "NEAR":
      return /^[a-z0-9._-]{2,64}\.near$/.test(address) || /^[a-fA-F0-9]{64}$/.test(address);
    case "APT":
    case "SUI":
      return /^0x[a-fA-F0-9]{1,64}$/.test(address);
    case "INJ":
      return /^inj1[a-z0-9]{20,60}$/.test(address);
    default:
      return false;
  }
}

export function validateClientTransakPurchase(purchase: TransakPurchase): string | null {
  const asset = purchase.asset.trim().toUpperCase();
  const address = purchase.address.trim();
  const amount = Number(purchase.amount);
  if (!ASSET_NETWORKS[asset]) return `${asset || "This asset"} is not available through Transak here.`;
  if (!Number.isFinite(amount) || amount < 1 || amount > 50000) {
    return "Enter an amount from 1 to 50,000 in the selected fiat currency.";
  }
  if (!hasValidAddressFormat(asset, address)) {
    return `Enter a valid ${ASSET_NETWORKS[asset]} wallet address for ${asset}.`;
  }
  if (purchase.paymentMethod !== "card" && purchase.paymentMethod !== "google") {
    return "Choose card or Google Pay. Transak will show any additional eligible methods in its checkout.";
  }
  return null;
}

export async function fetchTransakConfig(): Promise<TransakConfigStatus> {
  const response = await fetch("/api/transak/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    cache: "no-store",
  });
  const result = await response.json() as TransakConfigStatus;
  if (!response.ok) throw new Error(result.error || "Transak setup could not be checked.");
  return result;
}

export function submitTransakCheckout(purchase: TransakPurchase): boolean {
  const targetName = `transak-checkout-${Date.now()}`;
  const checkoutWindow = window.open("", targetName);
  if (!checkoutWindow) return false;

  const form = document.createElement("form");
  form.method = "POST";
  form.action = "/api/transak/widget-session";
  form.target = targetName;
  form.hidden = true;

  const fields: Record<string, string> = {
    asset: purchase.asset,
    fiat: purchase.fiat,
    amount: String(purchase.amount),
    address: purchase.address,
    paymentMethod: purchase.paymentMethod,
  };
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
  form.remove();
  return true;
}
