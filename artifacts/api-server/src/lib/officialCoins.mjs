/**
 * officialCoins.mjs — canonical registry of the official OrahDEX coins.
 *
 * DISPLAY / EXTERNAL-LINK ONLY. This registry exists so the exchange can
 * show Parminder's coins (Solana mint + Base/Zora coins) with their exact
 * contract addresses and links out to the venue where each coin actually
 * trades (Zora) and its block explorer.
 *
 * It is deliberately NOT part of any money path:
 *  - not in tokenRegistry.ts (funding/balance verification),
 *  - not a ledger asset, deposit-crediting asset or withdrawal asset,
 *  - not an orderbook/pair symbol — nothing here can be ordered, matched
 *    or credited on OrahDEX while trading gates are off (or on: enabling
 *    any of these as a tradable market needs its own reviewed change).
 *
 * Each entry is a SEPARATE asset identified by chain + contract/mint.
 * They are not bridged, not redeemable 1:1 and do not share a price,
 * even where names/symbols collide (two $orahdex coins, OrahDEX vs the
 * internal ORAH symbol). IDs are contract-scoped, never symbol-only.
 *
 * Addresses confirmed by Parminder 2026-12-23; Base contracts verified
 * from the Zora profile/coin pages linking to BaseScan.
 */

export const OFFICIAL_COINS_DISCLAIMER =
  "Official OrahDEX coins are separate assets per chain and contract. " +
  "They are not bridged, not redeemable 1:1 and do not share a price. " +
  "They are listed for display with external links only and are not " +
  "tradable, depositable or creditable on OrahDEX.";

function coin(entry) {
  return Object.freeze({
    ...entry,
    displayOnly: true,
    tradableOnOrahdex: false,
    depositCrediting: false,
    ledgerAsset: false,
    separateAsset: true,
  });
}

export const OFFICIAL_ORAHDEX_COINS = Object.freeze([
  coin({
    id: "solana:E4Sw35f7p4N8t6xJz1vi3Zn8AYbnuiv42kr9hJDRpump",
    chain: "solana",
    chainId: null,
    address: "E4Sw35f7p4N8t6xJz1vi3Zn8AYbnuiv42kr9hJDRpump",
    name: "OrahDEX",
    symbol: "OrahDEX",
    type: "mint",
    profile: null,
    explorerUrl:
      "https://solscan.io/token/E4Sw35f7p4N8t6xJz1vi3Zn8AYbnuiv42kr9hJDRpump",
    // No verified external trade venue link yet (1 holder, no live
    // price found 2026-12-23) — explorer link only, do not invent one.
    externalTradeUrl: null,
  }),
  coin({
    id: "base:8453:0xe713c21533fa1a50f0aa8ad883982bb6818ada6c",
    chain: "base",
    chainId: 8453,
    address: "0xe713C21533fa1a50f0aa8ad883982BB6818AdA6c",
    name: "auragroup",
    symbol: "auragroup",
    type: "creator",
    profile: "@auragroup",
    explorerUrl:
      "https://basescan.org/token/0xe713c21533fa1a50f0aa8ad883982bb6818ada6c",
    externalTradeUrl: "https://zora.co/@auragroup/creator-coin",
  }),
  coin({
    id: "base:8453:0xbfff4fbf657fc081747766e149229d5f394668ae",
    chain: "base",
    chainId: 8453,
    address: "0xbfff4fbf657fc081747766e149229d5f394668ae",
    name: "OrahDEX",
    symbol: "orahdex",
    type: "creator",
    profile: "@orahdex",
    explorerUrl:
      "https://basescan.org/token/0xbfff4fbf657fc081747766e149229d5f394668ae",
    externalTradeUrl: "https://zora.co/@orahdex/creator-coin",
  }),
  coin({
    id: "base:8453:0xa4625bd47869549ce8175361c13907b69456af37",
    chain: "base",
    chainId: 8453,
    address: "0xa4625bd47869549ce8175361c13907b69456af37",
    name: "OrahDEX",
    symbol: "OrahDEX",
    type: "content",
    profile: "@orahdex",
    explorerUrl:
      "https://basescan.org/token/0xa4625bd47869549ce8175361c13907b69456af37",
    externalTradeUrl:
      "https://zora.co/coin/base:0xa4625bd47869549ce8175361c13907b69456af37",
  }),
  coin({
    id: "base:8453:0xd98e414336c8ac8630ee87ad952d6707cc4150ff",
    chain: "base",
    chainId: 8453,
    address: "0xd98e414336c8ac8630ee87ad952d6707cc4150ff",
    name: "OrahDEX",
    symbol: "orahdex",
    type: "tag",
    profile: "@orahdex",
    explorerUrl:
      "https://basescan.org/token/0xd98e414336c8ac8630ee87ad952d6707cc4150ff",
    externalTradeUrl: "https://zora.co/tag/orahdex",
  }),
  coin({
    id: "base:8453:0x116b6d15a9fb193685dcf83bb88b0024e1c616ae",
    chain: "base",
    chainId: 8453,
    address: "0x116b6d15a9fb193685dcf83bb88b0024e1c616ae",
    name: "The Mecha Tiger of OrahDEX",
    symbol: "MTOD",
    type: "content",
    profile: "@auragroup",
    explorerUrl:
      "https://basescan.org/token/0x116b6d15a9fb193685dcf83bb88b0024e1c616ae",
    externalTradeUrl:
      "https://zora.co/coin/base:0x116b6d15a9fb193685dcf83bb88b0024e1c616ae",
  }),
]);

/** Fresh plain-object copies for API responses (registry stays frozen). */
export function listOfficialCoins() {
  return OFFICIAL_ORAHDEX_COINS.map((c) => ({ ...c }));
}

export function officialCoinById(id) {
  const found = OFFICIAL_ORAHDEX_COINS.find((c) => c.id === id);
  return found ? { ...found } : null;
}
