import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateQuoteValidity } from "../src/lib/providerSwapIdentity.mjs";
import { swapQuoteEligibility } from "../src/lib/reownSwapPairs.mjs";

const panel = readFileSync(new URL("../src/components/LetsExchangePanel.tsx", import.meta.url), "utf8");
const bridge = readFileSync(new URL("../src/components/BridgeAggPanel.tsx", import.meta.url), "utf8");
const swap = readFileSync(new URL("../src/pages/Swap.tsx", import.meta.url), "utf8");
const socket = readFileSync(new URL("../../api-server/src/bridges/SocketBridgeProvider.ts", import.meta.url), "utf8");

test("quote-only comparison valid, selectable, never executable", () => {
  const v = evaluateQuoteValidity({ venue_quotes: [
    { venue: "simpleswap", output: "15.3", canExecute: false },
    { venue: "changenow", output: "15.37", canExecute: false },
  ] });
  assert.equal(v.valid, true); assert.equal(v.executable, false);
  assert.equal(v.activeQuote.venue, "changenow");
  const sel = evaluateQuoteValidity({ venue_quotes: [
    { venue: "simpleswap", output: "15.3", canExecute: false },
  ] }, { selectedVenue: "simpleswap" });
  assert.equal(sel.valid, true); assert.equal(sel.executable, false);
  assert.match(panel, /canCreateExchange = hasValidQuote && executionReady && quoteValidity\.executable/);
  assert.match(panel, /Quote details · execution unavailable/);
  assert.doesNotMatch(panel, /canSelect = quote\.canExecute/);
});

test("retired/stale/expired/missing selected venue invalid", () => {
  assert.equal(evaluateQuoteValidity({ venue_quotes: [{ venue: "letsexchange", output: "9", canExecute: true }] }).valid, false);
  assert.equal(evaluateQuoteValidity({ stale: true, venue_quotes: [{ venue: "simpleswap", output: "9", canExecute: false }] }).valid, false);
  assert.equal(evaluateQuoteValidity({ venue_quotes: [{ venue: "simpleswap", output: "9", canExecute: false }] }, { selectedVenue: "changelly" }).valid, false);
  const exec = evaluateQuoteValidity({ venue_quotes: [{ venue: "simpleswap", output: "9", canExecute: true }] });
  assert.equal(exec.valid, true); assert.equal(exec.executable, true);
});

test("A8 no provider liquidity", () => {
  assert.equal(swapQuoteEligibility({ symbol: "A8" }, { symbol: "ETH" }).quotable, false);
  assert.match(swapQuoteEligibility({ symbol: "ETH" }, { symbol: "A8" }).reason, /Trade tab/);
});

test("bridge single Socket truth, wallet/empty/error states, env-only key", () => {
  assert.doesNotMatch(bridge, /multiple providers|Aggregating quotes/);
  assert.match(bridge, /Connect wallet to get bridge quotes/);
  assert.match(bridge, /No Socket bridge route/);
  assert.match(bridge, /View quote details · Bridge execution unavailable/);
  assert.match(socket, /process\.env\.SOCKET_API_KEY/);
  assert.doesNotMatch(socket, /const SOCKET_API_KEY\s*=\s*"/);
});

test("dex aggregator path, RPC vs liquidity, protocol truth", () => {
  assert.match(swap, /\$\{API_BASE\}\/aggregator\/quote\?/);
  assert.doesNotMatch(swap, /\/dex\/aggregator\/quote/);
  assert.match(swap, /RPC \/ quote service unavailable/);
  assert.match(swap, /No liquidity found/);
  assert.match(swap, /another protocol's quote is not substituted/);
  assert.match(swap, /View quote details · DEX execution unavailable/);
});

test("details reset and exact balance identity", () => {
  const depth = readFileSync(new URL("../src/components/trading/ProviderQuoteDepth.tsx", import.meta.url), "utf8");
  assert.match(panel, /setQuoteOnlyNotice\(false\)/);
  assert.match(bridge, /setShowQuoteDetails\(false\)/);
  assert.match(bridge, /providerStatus\.configured/);
  assert.match(bridge, /contractAddress\?\.toLowerCase\(\) === fromToken\.address\.toLowerCase\(\)/);
  assert.match(swap, /setDexDetails\(false\)/);
  assert.match(swap, /contractAddress\?\.toLowerCase\(\) === fromToken\.address\.toLowerCase\(\)/);
  assert.match(swap, /displayQuote && amountIn/);
  assert.match(depth, /Quote samples may be recorded for audit only/);
  assert.match(depth, /quoteJournal\?\.status === "unavailable"/);
});
