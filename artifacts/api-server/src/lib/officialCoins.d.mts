export interface OfficialCoin {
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
  depositCrediting: false;
  ledgerAsset: false;
  separateAsset: true;
}

export declare const OFFICIAL_COINS_DISCLAIMER: string;
export declare const OFFICIAL_ORAHDEX_COINS: readonly OfficialCoin[];
export declare function listOfficialCoins(): OfficialCoin[];
export declare function officialCoinById(id: string): OfficialCoin | null;
