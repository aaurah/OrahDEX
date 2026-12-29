import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validateTransakPurchase } from "../src/lib/transakCheckout.mjs";

const support = await readFile(new URL("../src/routes/support.ts", import.meta.url), "utf8");
const transak = await readFile(new URL("../src/lib/transakCheckout.mjs", import.meta.url), "utf8");
const chart = await readFile(new URL("../../bsv-dex/src/components/ui/chart.tsx", import.meta.url), "utf8");
const bridge = await readFile(new URL("../../bsv-dex/src/components/BridgeHistory.tsx", import.meta.url), "utf8");
const coinInfo = await readFile(new URL("../../bsv-dex/src/components/mobile/CoinInfoSheet.tsx", import.meta.url), "utf8");

test("RATE: public FAQ read is rate-limited and bounded-paginated", () => {
  assert.match(support, /faqReadLimiter = rateLimit\(\{ windowMs: 60_000, limit: 60/);
  assert.match(support, /router\.get\("\/support\/faqs", faqReadLimiter/);
  assert.match(support, /\.limit\(limit\)\.offset\(offset\)/);
  assert.match(support, /Math\.min\(rawLimit, 200\)/);
  assert.match(support, /Math\.min\(rawOffset, 10_000\)/);
});

test("ReDoS: address validators use literal bounded regexes with length cap", () => {
  assert.doesNotMatch(transak, /new RegExp/);
  assert.match(transak, /address\.length > 128/);
  const oversized = "1".repeat(100_000);
  const started = Date.now();
  const result = validateTransakPurchase({
    asset: "SOL", fiat: "USD", amount: 10, address: oversized, paymentMethod: "card",
  });
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 1000, "oversized input rejected fast");
  const valid = validateTransakPurchase({
    asset: "SOL", fiat: "USD", amount: 10,
    address: "11111111111111111111111111111111", paymentMethod: "card",
  });
  assert.equal(valid.ok, true);
});

test("XSS: chart style block only interpolates allowlisted key/color/id", () => {
  assert.match(chart, /\^\[A-Za-z0-9_-\]\{1,64\}\$/);
  assert.match(chart, /#\[0-9a-fA-F\]\{3,8\}/);
  assert.doesNotMatch(chart, /replace\(\/<\\\/style>\/gi/);
});

test("XSS: third-party hrefs are https-only", () => {
  assert.match(bridge, /url\.protocol === "https:"/);
  assert.match(bridge, /href=\{safeHttpsUrl\(hashIn\.link\)\}/);
  assert.match(coinInfo, /u\.protocol === "https:"/);
  assert.match(coinInfo, /href=\{safeHref\}/);
});
