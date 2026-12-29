export const TRANSAK_ASSETS = Object.freeze({
  BTC: { network: "bitcoin", addressType: "bitcoin" },
  ETH: { network: "ethereum", addressType: "evm" },
  SOL: { network: "solana", addressType: "solana" },
  XRP: { network: "ripple", addressType: "xrp" },
  BNB: { network: "bsc", addressType: "evm" },
  ADA: { network: "cardano", addressType: "cardano" },
  DOGE: { network: "dogecoin", addressType: "dogecoin" },
  AVAX: { network: "avalanche", addressType: "evm" },
  MATIC: { network: "polygon", addressType: "evm" },
  LINK: { network: "ethereum", addressType: "evm" },
  DOT: { network: "polkadot", addressType: "polkadot" },
  UNI: { network: "ethereum", addressType: "evm" },
  ATOM: { network: "cosmos", addressType: "cosmos" },
  LTC: { network: "litecoin", addressType: "litecoin" },
  BCH: { network: "bitcoincash", addressType: "bitcoincash" },
  NEAR: { network: "near", addressType: "near" },
  ARB: { network: "arbitrum", addressType: "evm" },
  OP: { network: "optimism", addressType: "evm" },
  APT: { network: "aptos", addressType: "hex" },
  SUI: { network: "sui", addressType: "hex" },
  INJ: { network: "injective", addressType: "cosmos-injective" },
});

export const TRANSAK_FIATS = Object.freeze([
  "USD", "EUR", "GBP", "AUD", "CAD", "SGD", "JPY", "AED", "INR", "BRL", "MXN", "CHF",
]);

const PAYMENT_METHODS = Object.freeze({
  card: "credit_debit_card",
  google: "google_pay",
});


function validAddress(type, address) {
  // Length cap before any regex work (ReDoS / oversized-input guard).
  if (typeof address !== "string" || address.length === 0 || address.length > 128) return false;
  switch (type) {
    case "evm":
      return /^0x[a-fA-F0-9]{40}$/.test(address);
    case "bitcoin":
      return /^(bc1[a-z0-9]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/i.test(address);
    case "solana":
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
    case "xrp":
      return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address);
    case "cardano":
      return /^addr1[a-z0-9]{20,100}$/.test(address);
    case "dogecoin":
      return /^[D9][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
    case "polkadot":
      return /^[1-9A-HJ-NP-Za-km-z]{47,49}$/.test(address);
    case "cosmos":
      return /^cosmos1[a-z0-9]{20,60}$/.test(address);
    case "cosmos-injective":
      return /^inj1[a-z0-9]{20,60}$/.test(address);
    case "litecoin":
      return /^(ltc1[a-z0-9]{11,87}|[LM3][1-9A-HJ-NP-Za-km-z]{25,34})$/i.test(address);
    case "bitcoincash":
      return /^(bitcoincash:)?[qp][a-z0-9]{40,70}$/.test(address) ||
        /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
    case "near":
      return /^[a-z0-9._-]{2,64}\.near$/.test(address) || /^[a-fA-F0-9]{64}$/.test(address);
    case "hex":
      return /^0x[a-fA-F0-9]{1,64}$/.test(address);
    default:
      return false;
  }
}

export function validateTransakPurchase(input) {
  if (!input || typeof input !== "object") return { ok: false, error: "Purchase details are missing." };

  const asset = typeof input.asset === "string" ? input.asset.trim().toUpperCase() : "";
  const fiat = typeof input.fiat === "string" ? input.fiat.trim().toUpperCase() : "";
  const amount = Number(input.amount);
  const address = typeof input.address === "string" ? input.address.trim() : "";
  const paymentMethod = typeof input.paymentMethod === "string" ? input.paymentMethod.trim() : "";
  const assetConfig = TRANSAK_ASSETS[asset];

  if (!assetConfig) {
    return { ok: false, error: `${asset || "That asset"} is not supported by Transak checkout here.` };
  }
  if (!TRANSAK_FIATS.includes(fiat)) {
    return { ok: false, error: `The selected fiat currency (${fiat || "unknown"}) is not supported by this Transak flow.` };
  }
  if (!Number.isFinite(amount) || amount < 1 || amount > 50000) {
    return { ok: false, error: "Enter a purchase amount from 1 to 50,000 in the selected fiat currency." };
  }
  if (!validAddress(assetConfig.addressType, address)) {
    return { ok: false, error: `Enter a valid ${assetConfig.network} wallet address for ${asset}.` };
  }
  if (!Object.hasOwn(PAYMENT_METHODS, paymentMethod)) {
    return { ok: false, error: "Choose a payment method supported by this Transak flow." };
  }

  return {
    ok: true,
    value: { asset, fiat, amount, address, paymentMethod, ...assetConfig },
  };
}

export function buildTransakWidgetParams(purchase, { apiKey, environment, referrerDomain }) {
  return {
    apiKey,
    referrerDomain,
    environment,
    productsAvailed: "BUY",
    cryptoCurrencyCode: purchase.asset,
    network: purchase.network,
    fiatCurrency: purchase.fiat,
    fiatAmount: purchase.amount,
    defaultPaymentMethod: PAYMENT_METHODS[purchase.paymentMethod],
    walletAddress: purchase.address,
    disableWalletAddressForm: true,
  };
}

export function normalizeTransakEnvironment(value) {
  if (value === undefined || value === "") return "STAGING";
  if (value === "STAGING" || value === "PRODUCTION") return value;
  throw new Error("Transak environment must be STAGING or PRODUCTION.");
}

export function getTransakApiHosts(environment) {
  return environment === "PRODUCTION"
    ? { token: "https://api.transak.com/partners/api/v2/refresh-token", widget: "https://api-gateway.transak.com/api/v2/auth/session" }
    : { token: "https://api-stg.transak.com/partners/api/v2/refresh-token", widget: "https://api-gateway-stg.transak.com/api/v2/auth/session" };
}

export function isValidTransakWidgetUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "global.transak.com" || url.hostname === "global-stg.transak.com");
  } catch {
    return false;
  }
}
