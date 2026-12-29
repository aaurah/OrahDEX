import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  resolveWalletIdentity, senderMatchesOwner, evaluateQuoteValidity,
  pickExactCoin, catalogBalanceMatch,
} from "../src/lib/providerSwapIdentity.mjs";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const panel = readFileSync(new URL("../src/components/LetsExchangePanel.tsx", import.meta.url), "utf8");
const exchange = readFileSync(new URL("../src/pages/Exchange.tsx", import.meta.url), "utf8");
const balances = readFileSync(new URL("../src/hooks/useEvmBalances.ts", import.meta.url), "utf8");

test("H1 distinct wallet sources conflict and fail closed", () => {
  assert.deepEqual(resolveWalletIdentity({ wagmi: B, store: A, prop: A }),
    { address: null, conflict: true, addresses: [B, A] });
  assert.equal(resolveWalletIdentity({ wagmi: B, store: B }).address, B);
  assert.equal(senderMatchesOwner(B, A), false);
  assert.equal(senderMatchesOwner(A.toUpperCase().replace("0X", "0x"), A), true);
  assert.match(panel, /senderMatchesOwner\(evmAddress, order\.owner_wallet\)/);
  assert.match(panel, /const ownerWallet = mainIdentity\.address/);
  assert.doesNotMatch(panel, /storeAddress \?\? evmAddress/);
});

test("H2 history reachable after reload, one store, no deposit in Exchange list", () => {
  assert.match(panel, /<HistoryView onClose=/);
  assert.match(panel, /History<\/button>|History\n/);
  assert.match(exchange, /LS_HISTORY = "le_swap_history"/);
  assert.match(exchange, /status may be stale/);
});

test("H3 stale/retired/expired invalid; quote-only valid not executable, no venue substitution", () => {
  assert.equal(evaluateQuoteValidity({ amount: "10", best_venue: "simpleswap", stale: true }).valid, false);
  assert.equal(evaluateQuoteValidity({ amount: "10", best_venue: "letsexchange" }).valid, false);
  const quoteOnly = evaluateQuoteValidity({ amount: "10", venue_quotes: [
    { venue: "stealthex", output: "11", canExecute: false },
    { venue: "simpleswap", output: "10", canExecute: false },
  ] });
  assert.equal(quoteOnly.valid, true);
  assert.equal(quoteOnly.executable, false);
  assert.equal(quoteOnly.activeQuote.venue, "stealthex");
  assert.equal(evaluateQuoteValidity({ amount: "10", best_venue: "simpleswap",
    rate_id_expired_at: String(Math.floor(Date.now() / 1000) - 5) }).valid, false);
  const quotes = { amount: "10", venue_quotes: [
    { venue: "simpleswap", output: "10", canExecute: true },
    { venue: "changenow", output: "11", canExecute: true },
  ] };
  assert.equal(evaluateQuoteValidity(quotes).activeQuote.venue, "changenow");
  assert.equal(evaluateQuoteValidity(quotes, { selectedVenue: "changelly" }).valid, false);
});

test("H4 exact chain preselection, symbol ambiguity selects nothing", () => {
  const coins = [
    { symbol: "USDT", network: "ETH", assetId: "usdt-eth" },
    { symbol: "USDT", network: "BSC", assetId: "usdt-bsc" },
    { symbol: "ETH", network: "ETH", assetId: "eth" },
  ];
  assert.equal(pickExactCoin(coins, "USDT", "BSC").assetId, "usdt-bsc");
  assert.equal(pickExactCoin(coins, "USDT"), null);
  assert.equal(pickExactCoin(coins, "USDT", "SOL"), null);
  assert.match(exchange, /initialFromNetwork=\{fromCoin\?\.network/);
});

test("H5 catalog balance exact contract, fake token inherits nothing", () => {
  const real = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
  const fake = "0x3333333333333333333333333333333333333333";
  const rows = [
    { symbol: "USDT", amount: 5, contractAddress: real, chainId: 1 },
    { symbol: "USDT", amount: 999999, contractAddress: fake, chainId: 1, isCustom: true },
    { symbol: "ETH", amount: 2, isNative: true, chainId: 1 },
  ];
  assert.equal(catalogBalanceMatch(rows, { symbol: "USDT", contractAddress: real }, { chainId: 1 }).amount, 5);
  assert.equal(catalogBalanceMatch(rows, { symbol: "USDT" }, { chainId: 1 }), null);
  assert.equal(catalogBalanceMatch(rows, { symbol: "ETH" }, { chainId: 1, nativeSymbol: "ETH" }).amount, 2);
  assert.doesNotMatch(balances, /prices\[sym\] = \{ usd: 1/);
  assert.match(balances, /unverified/);
});
