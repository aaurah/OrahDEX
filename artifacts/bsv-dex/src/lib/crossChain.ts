export const ASSET_NATIVE_CHAIN: Record<string, string> = {
  BSV:  "bsv",
  BTC:  "bitcoin",
  BCH:  "bitcoin-cash",
  LTC:  "litecoin",
  DOGE: "dogecoin",
  ADA:  "cardano",
  SOL:  "solana",
  TRX:  "tron",
  XRP:  "ripple",
  DOT:  "polkadot",
  ATOM: "cosmos",
  XLM:  "stellar",
  ALGO: "algorand",
  NEAR: "near",
  SUI:  "sui",
  APT:  "aptos",
  FIL:  "filecoin",
  HBAR: "hedera",
  ICP:  "internet-computer",
  VET:  "vechain",
  TON:  "ton",
  KAS:  "kaspa",
  EGLD: "multiversx",
  DASH: "dash",
  ZEC:  "zcash",
};

export const CHAIN_DISPLAY: Record<string, string> = {
  cardano:             "Cardano",
  solana:              "Solana",
  tron:                "TRON",
  ripple:              "XRP Ledger",
  polkadot:            "Polkadot",
  cosmos:              "Cosmos",
  stellar:             "Stellar",
  algorand:            "Algorand",
  near:                "NEAR Protocol",
  sui:                 "Sui",
  aptos:               "Aptos",
  filecoin:            "Filecoin",
  hedera:              "Hedera",
  "internet-computer": "Internet Computer",
  vechain:             "VeChain",
  ton:                 "TON",
  kaspa:               "Kaspa",
  multiversx:          "MultiversX",
  bitcoin:             "Bitcoin",
  "bitcoin-cash":      "Bitcoin Cash",
  litecoin:            "Litecoin",
  dogecoin:            "Dogecoin",
  dash:                "Dash",
  zcash:               "Zcash",
  bsv:                 "BSV",
};

export const ADDRESS_PLACEHOLDERS: Record<string, string> = {
  cardano:  "addr1q…",
  solana:   "4Zg8…",
  tron:     "T…",
  ripple:   "r…",
  polkadot: "1…",
  cosmos:   "cosmos1…",
  stellar:  "G…",
  algorand: "ALGO…",
  near:     "you.near",
  bitcoin:  "bc1q…",
  litecoin: "L…",
  dogecoin: "D…",
  dash:     "X…",
  zcash:    "t1…",
};

export function getAssetNativeChain(symbol: string): string {
  return ASSET_NATIVE_CHAIN[symbol.toUpperCase()] ?? "evm";
}

export function walletCanReceive(
  walletNetwork: string | null | undefined,
  assetChain: string,
): boolean {
  const net = walletNetwork ?? "evm";
  if (assetChain === "evm")    return net === "evm";
  if (assetChain === "bsv")    return net === "bsv" || net === "bsv-test";
  if (assetChain === "bitcoin") return net === "btc";
  if (assetChain === "bitcoin-cash") return net === "bch";
  if (assetChain === "tron")   return net === "tron";
  if (assetChain === "solana") return net === "sol";
  if (assetChain === "ripple") return net === "xrp";
  if (assetChain === "litecoin") return net === "ltc";
  if (assetChain === "dogecoin") return net === "doge";
  return false;
}
