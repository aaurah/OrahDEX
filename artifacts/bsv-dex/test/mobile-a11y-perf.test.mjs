import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  BSV_NETWORK_INFO_TITLE, BSV_NETWORK_INFO_BODY, MARKET_DISCOVERY_NOTICE,
  nextTrapIndex, pollingInterval, MARKET_PAGE_SIZE, MARKET_MAX_RENDERED,
  nextVisibleCount, initialVisibleCount, isAndroidDownloadAvailable,
} from "../src/lib/mobileA11y.mjs";

const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");
const trade = await read("../src/pages/mobile/MobileTrade.tsx");
const markets = await read("../src/pages/mobile/MobileMarkets.tsx");
const selector = await read("../src/components/mobile/MobileMarketSelector.tsx");
const keeper = await read("../src/components/mobile/MobileTabKeeper.tsx");
const hook = await read("../src/hooks/useModalFocus.ts");
const exchange = await read("../src/pages/Exchange.tsx");
const androidSettings = await read("../src/components/settings/AndroidAppSettings.tsx");
const androidRelease = await read("../src/lib/androidRelease.ts");
const assetlinks = JSON.parse(await read("../public/.well-known/assetlinks.json"));

test("A11Y-01 dialog focus: initial, trap, inert background, restore opener", () => {
  assert.match(hook, /openerRef\.current =\s*\n?\s*document\.activeElement/);
  assert.match(hook, /container\.focus\(\{ preventScroll: true \}\)/);
  assert.match(hook, /nextTrapIndex\(items\.length, current, event\.shiftKey\)/);
  assert.match(hook, /child\.setAttribute\("inert", ""\)/);
  assert.match(hook, /child\.setAttribute\("aria-hidden", "true"\)/);
  assert.match(hook, /opener\.isConnected[\s\S]*?opener\.focus/);
  assert.match(trade, /useModalFocus\(showOrderForm, orderFormSheetRef\)/);
  assert.match(trade, /useModalFocus\(showOrderForm && orderTypeOpen, orderTypeSheetRef\)/);
  assert.match(trade, /ref=\{orderFormSheetRef\}\s*\n\s*tabIndex=\{-1\}/);
  assert.match(trade, /ref=\{orderTypeSheetRef\}\s*\n\s*tabIndex=\{-1\}/);
  // Escape still closes nested sheet first, scroll lock preserved.
  assert.match(trade, /if \(orderTypeOpen\) \{\s*setOrderTypeOpen\(false\);/);
  assert.match(trade, /document\.body\.style\.overflow = "hidden"/);
});

test("nextTrapIndex wraps both directions and handles escape", () => {
  assert.equal(nextTrapIndex(3, 2, false), 0);
  assert.equal(nextTrapIndex(3, 0, true), 2);
  assert.equal(nextTrapIndex(3, 1, false), 2);
  assert.equal(nextTrapIndex(3, -1, false), 0);
  assert.equal(nextTrapIndex(3, -1, true), 2);
  assert.equal(nextTrapIndex(0, -1, false), -1);
});

test("A11Y-02 icon-only controls have names; toggles expose pressed", () => {
  assert.match(trade, /aria-pressed=\{starred\} aria-label=\{starred \? `Remove \$\{symbol\} from favourites`/);
  assert.match(trade, /aria-label=\{`About \$\{base\}`\}/);
  assert.match(trade, /aria-label="Close notifications"/);
  assert.match(trade, /aria-label=\{`Dismiss notification: \$\{n\.title\}`\}/);
  assert.match(markets, /aria-pressed=\{isFav\}/);
  assert.match(markets, /aria-label=\{isFav \? `Remove \$\{m\.base\}\/\$\{m\.quote\} from favourites`/);
  assert.match(markets, /aria-label="Clear search"/);
  assert.match(selector, /aria-label="Close market selector"/);
});

test("A11Y-03 persistent associated labels, 16px inputs (no iOS zoom)", () => {
  for (const id of ["mobile-stop-price", "mobile-trailing-rate", "mobile-limit-price", "mobile-trade-amount", "mobile-receive-address"]) {
    assert.match(trade, new RegExp(`htmlFor="${id}"`), id);
    assert.match(trade, new RegExp(`id="${id}"`), id);
  }
  assert.match(trade, /id="mobile-trade-amount"[\s\S]*?text-base/);
  assert.match(markets, /htmlFor="mobile-market-search"/);
  assert.match(markets, /id="mobile-market-search"[\s\S]*?text-base/);
  assert.match(selector, /htmlFor="mobile-selector-search"/);
});

test("A11Y-04 44px hit areas for favourite and percentage targets", () => {
  assert.match(markets, /aria-pressed=\{isFav\}[\s\S]*?className="flex h-11 w-11/);
  assert.match(markets, /min-h-\[44px\] min-w-\[68px\]/);
  assert.match(markets, /<Star size=\{13\}/); // icon itself stays small
});

test("MOB-01 BSV banner makes no unsupported speed/fee claim", () => {
  assert.equal(BSV_NETWORK_INFO_TITLE, "BSV Network Information");
  assert.match(BSV_NETWORK_INFO_BODY, /depend on network conditions and the settlement route/);
  assert.match(BSV_NETWORK_INFO_BODY, /does not mean trading or settlement is available/);
  assert.doesNotMatch(markets, /Fastest Settlement|<5s|0\.001 fee|No bridges/);
  assert.match(markets, /\{BSV_NETWORK_INFO_TITLE\}/);
});

test("MOB-02 discovery is distinguished from verified readiness", () => {
  assert.match(MARKET_DISCOVERY_NOTICE, /listed for discovery/);
  assert.match(MARKET_DISCOVERY_NOTICE, /does not mean trading or settlement is available/);
  assert.match(MARKET_DISCOVERY_NOTICE, /verified readiness is checked on the trade screen/);
  assert.match(markets, /data-testid="text-market-discovery"/);
  assert.match(markets, /Listing is for discovery; trading readiness is checked on the trade screen/);
  assert.doesNotMatch(markets, /aria-label=\{`Buy /);
});

test("PERF-01 non-essential polling pauses inactive/hidden, cache shared", () => {
  assert.equal(pollingInterval(5000, { active: true, visible: true }), 5000);
  assert.equal(pollingInterval(5000, { active: false, visible: true }), false);
  assert.equal(pollingInterval(5000, { active: true, visible: false }), false);
  for (const base of [5000, 30000, 300_000]) {
    assert.match(trade, new RegExp(`pollingInterval\\(${base === 300_000 ? "300_000" : base}, \\{ active, visible: pageVisible \\}\\)`));
  }
  assert.doesNotMatch(trade, /refetchInterval: 5000,/);
  assert.match(trade, /queryKey: \["ticker", symbol\][\s\S]*?staleTime: 4000/);
  assert.match(keeper, /<MobileTrade symbol=\{tradeSymbol\} active=\{act\("trade"\)\} \/>/);
  // Settlement/recovery paths are not visibility-gated by this helper.
  assert.doesNotMatch(trade, /HtlcLockRecovery[\s\S]{0,200}pollingInterval/);
});

test("PERF-02 bounded rendering with capped increments", () => {
  assert.equal(initialVisibleCount(10000), MARKET_PAGE_SIZE);
  assert.equal(nextVisibleCount(50, 10000), 100);
  assert.equal(nextVisibleCount(MARKET_MAX_RENDERED, 10000), MARKET_MAX_RENDERED);
  assert.equal(nextVisibleCount(280, 10000), MARKET_MAX_RENDERED);
  assert.doesNotMatch(markets, /v \+ 200|useState\(100\)/);
  assert.match(markets, /nextVisibleCount\(v, rows\.length\)/);
  assert.match(markets, /aria-live="polite"/);
  assert.match(markets, /const MexcRow = memo\(function MexcRow/);
});

test("UX-R08 disclosure regression: read-only notice + connect label", () => {
  assert.match(exchange, /data-testid="text-exchange-read-only"[\s\S]*?\{EXCHANGE_READ_ONLY_NOTICE\}/);
  assert.match(exchange, /Connect wallet \(read-only\)/);
});

test("UX-R08 closed drawers/tabs are not focusable", () => {
  for (const src of [trade, selector, keeper]) {
    assert.match(src, /aria-hidden=\{!open\}[\s\S]*?inert=\{!open \? "" : undefined\}|aria-hidden=\{!active\}[\s\S]*?inert=\{!active \? "" : undefined\}/);
  }
  assert.match(trade, /translate-x-full invisible/);
  assert.match(selector, /-translate-x-full invisible/);
});

test("disabled reason is associated with submit; sticky uses same predicate", () => {
  assert.match(trade, /id="mobile-submit-reason" role="status"/);
  assert.match(trade, /aria-describedby=\{submitReason \? "mobile-submit-reason" : undefined\}/);
  assert.match(trade, /data-testid="action-buy"[\s\S]*?!canSubmit/);
  assert.match(trade, /data-testid="action-sell"[\s\S]*?!canSubmit/);
});

test("wallet: no popup on refresh, expired session is honest disconnected", async () => {
  const main = await read("../src/production-main.tsx");
  assert.match(main, /reconnectOnMount: false/);
  assert.doesNotMatch(main, /reconnectOnMount: true/);
  const restore = await read("../src/lib/walletSessionRestore.ts");
  assert.match(restore, /no-session/);
});

test("AND-01/02 download gated on signing evidence; no v1.5.1 claim", () => {
  const good = {
    downloadStatus: "published",
    apkUrl: "https://example.invalid/app.apk",
    sha256: "a".repeat(64),
    certificateSha256: Array(32).fill("AB").join(":"),
  };
  assert.equal(isAndroidDownloadAvailable(good), true);
  for (const patch of [
    { downloadStatus: "pending" }, { apkUrl: null }, { sha256: null },
    { certificateSha256: null }, { sha256: "short" },
    { apkUrl: "http://example.invalid/app.apk" },
  ]) assert.equal(isAndroidDownloadAvailable({ ...good, ...patch }), false, JSON.stringify(patch));
  assert.equal(isAndroidDownloadAvailable(null), false);
  assert.match(androidSettings, /isAndroidDownloadAvailable\(r\)/);
  assert.doesNotMatch(androidRelease, /version: "1\.5\.1"/);
  assert.match(androidRelease, /v1\.5\.1 build is[\s\S]*?NOT released/);
  // assetlinks fingerprint must match the published signing certificate.
  const cert = androidRelease.match(/certificateSha256: "([0-9A-F:]+)"/)[1];
  assert.equal(assetlinks[0].target.package_name, "com.orahdex.app");
  assert.deepEqual(assetlinks[0].target.sha256_cert_fingerprints, [cert]);
});
