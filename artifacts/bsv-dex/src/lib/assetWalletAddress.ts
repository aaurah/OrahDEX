type AssetAddressFamily =
  | "evm" | "btc" | "sol" | "xrp" | "cardano" | "doge" | "polkadot"
  | "cosmos" | "ltc" | "bch" | "near" | "hex" | "cosmos-injective" | "bsv";

type InternalAddressKey =
  | "internalEvmAddress" | "internalBsvAddress" | "internalBchAddress"
  | "internalBtcAddress" | "internalSolAddress" | "internalXrpAddress"
  | "internalLtcAddress" | "internalDogeAddress";

export interface AssetWalletAddressSources {
  activeAddress: string | null;
  activeNetwork: string | null;
  provider: string | null;
  reownEvmAddress?: string | null;
  reownBitcoinAddress?: string | null;
  reownSolanaAddress?: string | null;
  internalAddresses?: Partial<Record<InternalAddressKey, string | null>>;
}

const ASSET_FAMILY: Record<string, AssetAddressFamily> = {
  BTC: "btc", ETH: "evm", BSV: "bsv", SOL: "sol", XRP: "xrp",
  BNB: "evm", ADA: "cardano", DOGE: "doge", AVAX: "evm", MATIC: "evm",
  LINK: "evm", DOT: "polkadot", UNI: "evm", ATOM: "cosmos", LTC: "ltc",
  BCH: "bch", NEAR: "near", ARB: "evm", OP: "evm", APT: "hex",
  SUI: "hex", INJ: "cosmos-injective", USDT: "evm", USDC: "evm",
};

const ACTIVE_NETWORK: Partial<Record<AssetAddressFamily, string>> = {
  evm: "evm", btc: "btc", sol: "sol", xrp: "xrp", doge: "doge",
  ltc: "ltc", bch: "bch", bsv: "bsv",
  cardano: "cardano", polkadot: "polkadot", cosmos: "cosmos",
  near: "near", hex: "aptos", "cosmos-injective": "injective",
};

const INTERNAL_ADDRESS_KEY: Partial<Record<AssetAddressFamily, InternalAddressKey>> = {
  evm: "internalEvmAddress", bsv: "internalBsvAddress", bch: "internalBchAddress",
  btc: "internalBtcAddress", sol: "internalSolAddress", xrp: "internalXrpAddress",
  ltc: "internalLtcAddress", doge: "internalDogeAddress",
};

function isValidAddress(family: AssetAddressFamily, address: string): boolean {
  // Length cap before any regex work (ReDoS / oversized-input guard).
  if (typeof address !== "string" || address.length === 0 || address.length > 128) return false;
  switch (family) {
    case "evm":
      return /^0x[a-fA-F0-9]{40}$/.test(address);
    case "btc":
      return /^(bc1[a-z0-9]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/i.test(address);
    case "sol":
      return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
    case "xrp":
      return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address);
    case "cardano":
      return /^addr1[a-z0-9]{20,100}$/.test(address);
    case "doge":
      return /^[D9][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
    case "polkadot":
      return /^[1-9A-HJ-NP-Za-km-z]{47,49}$/.test(address);
    case "cosmos":
      return /^cosmos1[a-z0-9]{20,60}$/.test(address);
    case "cosmos-injective":
      return /^inj1[a-z0-9]{20,60}$/.test(address);
    case "ltc":
      return /^(ltc1[a-z0-9]{11,87}|[LM3][1-9A-HJ-NP-Za-km-z]{25,34})$/i.test(address);
    case "bch":
      return /^(bitcoincash:)?[qp][a-z0-9]{40,70}$/.test(address) ||
        /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
    case "near":
      return /^[a-z0-9._-]{2,64}\.near$/.test(address) || /^[a-fA-F0-9]{64}$/.test(address);
    case "hex":
      return /^0x[a-fA-F0-9]{1,64}$/.test(address);
    case "bsv":
      return /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(address);
  }
}

/**
 * Return only an address belonging to the asset's own network family.
 * Reown namespace accounts are read-only here; no wallet auth or chain switch
 * is triggered. Orah-derived addresses are used only while that wallet is active.
 */
export function resolveAssetWalletAddress(
  asset: string,
  sources: AssetWalletAddressSources,
): string | null {
  const family = ASSET_FAMILY[asset.toUpperCase()];
  if (!family) return null;

  const candidates: Array<string | null | undefined> = [];
  if (sources.activeNetwork === ACTIVE_NETWORK[family]) {
    candidates.push(sources.activeAddress);
  }

  if (family === "evm") candidates.push(sources.reownEvmAddress);
  if (family === "btc") candidates.push(sources.reownBitcoinAddress);
  if (family === "sol") candidates.push(sources.reownSolanaAddress);

  if (sources.provider === "orah-wallet") {
    const internalKey = INTERNAL_ADDRESS_KEY[family];
    if (internalKey) candidates.push(sources.internalAddresses?.[internalKey]);
  }

  return candidates.find((candidate): candidate is string => {
    const address = candidate?.trim();
    return Boolean(address && isValidAddress(family, address));
  }) ?? null;
}
