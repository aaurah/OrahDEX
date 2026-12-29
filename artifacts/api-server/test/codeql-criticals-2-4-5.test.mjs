import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  buildReownHistoryUrl,
  buildStealthExUrl,
  isEvmAddress,
  stealthExPathSegment,
} from "../src/lib/outboundRequestPolicy.mjs";

const wallet = await readFile(new URL("../src/routes/wallet.ts", import.meta.url), "utf8");
const stealth = await readFile(new URL("../src/lib/stealthex.ts", import.meta.url), "utf8");
const options = await readFile(new URL("../src/routes/options.ts", import.meta.url), "utf8");

test("CodeQL #5 wallet history requires exact EVM address and fixed origin", () => {
  const valid = "0x1111111111111111111111111111111111111111";
  assert.equal(isEvmAddress(valid), true);
  for (const bad of ["0x../admin", "0x1111%2f..", `${valid}?x=1`, "0x123", valid.slice(2)]) {
    assert.equal(isEvmAddress(bad), false, bad);
    assert.equal(buildReownHistoryUrl(bad, "eip155:1", "project"), null, bad);
  }
  const url = buildReownHistoryUrl(valid, "eip155:8453", "project");
  assert.equal(url.origin, "https://rpc.walletconnect.org");
  assert.equal(url.pathname, `/v1/account/${valid}/history`);
  assert.equal(url.searchParams.get("chainId"), "eip155:8453");
  assert.equal(buildReownHistoryUrl(valid, "eip155:1/../../admin", "project"), null);
  assert.match(wallet, /isEvmAddress\(address\)/);
  assert.doesNotMatch(wallet, /address\.startsWith\("0x"\)/);
});

test("CodeQL #4 StealthEX segments and paths cannot traverse or inject", () => {
  assert.equal(stealthExPathSegment("ETH"), "eth");
  assert.equal(stealthExPathSegment("usdt-trc20"), "usdt-trc20");
  for (const bad of ["../exchange", "eth/usdt", "eth%2fusdt", "eth?api_key=x", "..", ""]) {
    assert.equal(stealthExPathSegment(bad), null, bad);
  }
  const url = buildStealthExUrl("/range/eth/usdt", "key", { amount: 1 });
  assert.equal(url.origin, "https://api.stealthex.io");
  assert.equal(url.pathname, "/api/v2/range/eth/usdt");
  for (const bad of [
    "/range/../exchange",
    "/range/eth%2fusdt/usdt",
    "/exchange/../../admin",
    "//evil.example/exchange",
    "/unknown/eth",
  ]) {
    assert.equal(buildStealthExUrl(bad, "key"), null, bad);
  }
  assert.match(stealth, /stealthExPathSegment\(from\)/);
  assert.match(stealth, /stealthExPathSegment\(id\)/);
  assert.doesNotMatch(stealth, /startsWith\(SX_BASE/);
});

test("CodeQL #2 options caches use Map for prototype-shaped keys", () => {
  const cache = new Map();
  for (const key of ["__proto__", "constructor", "BTC"]) cache.set(key, key.length);
  assert.equal(cache.get("__proto__"), 9);
  assert.equal({}.polluted, undefined);
  assert.equal((options.match(/new Map<string, number \| null>\(\)/g) ?? []).length, 2);
  assert.doesNotMatch(options, /spotCache\[/);
  assert.doesNotMatch(options, /contracts\[cidStr\]/);
  assert.doesNotMatch(options, /byExpiry\[expiryKey\]/);
});
