import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const syncSource = await readFile(new URL("../src/lib/reown-account-sync.ts", import.meta.url), "utf8");
const syncExports = {};
vm.runInNewContext(ts.transpileModule(syncSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: syncExports });
const { parseReownCaipAddress, resolveReownAccountSync } = syncExports;

const owner = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15";
const other = `0x${"b".repeat(40)}`;

test("caipAddress-only restored session yields address and chain", () => {
  assert.equal(JSON.stringify(parseReownCaipAddress(`eip155:1:${owner}`)), JSON.stringify({ chainId: 1, address: owner }));
  assert.equal(JSON.stringify(parseReownCaipAddress(`eip155:8453:${other}`)), JSON.stringify({ chainId: 8453, address: other }));
  for (const bad of [null, "", "eip155:0:" + owner, "solana:mainnet:" + owner,
    "eip155:1:0x1234", `eip155:1.5:${owner}`, owner]) {
    assert.equal(parseReownCaipAddress(bad), null);
  }
});

test("stale provider label with no address does not block live Reown sync", () => {
  // Video repro: Reown connected, app header still "Connect".
  const resolved = resolveReownAccountSync({
    provider: "metamask", storedAddress: null,
    incomingAddress: owner, incomingChainId: 1,
    storedChainPreference: null, handCashLinkedAlongsideEvm: false,
  });
  assert.equal(resolved.address, owner); assert.equal(resolved.chainId, 1);
});

test("other provider holding an address stays isolated from Reown session", () => {
  assert.equal(resolveReownAccountSync({
    provider: "metamask", storedAddress: other,
    incomingAddress: owner, incomingChainId: 1,
    storedChainPreference: null, handCashLinkedAlongsideEvm: false,
  }), null);
  assert.equal(resolveReownAccountSync({
    provider: "orah-wallet", storedAddress: other,
    incomingAddress: owner, incomingChainId: 1,
    storedChainPreference: null, handCashLinkedAlongsideEvm: false,
  }), null);
});

test("AppKit money features are disabled; connect-only", async () => {
  const appkit = await readFile(new URL("../src/lib/reown-appkit.ts", import.meta.url), "utf8");
  for (const featurePattern of [
    /onramp:\s*false/, /swaps:\s*false/, /send:\s*false/, /receive:\s*false/,
    /history:\s*false/, /activity:\s*false/, /smartAccounts:\s*false/,
  ]) {
    assert.match(appkit, featurePattern);
  }
  assert.doesNotMatch(appkit, /swaps:\s*true|onramp:\s*true|smartAccounts:\s*true/);
  // Current account emitted on subscribe so restored sessions sync silently.
  assert.match(appkit, /getAccount\?\.\("eip155"\)/);
  assert.match(appkit, /parseReownCaipAddress\(acc\?\.caipAddress\)/);
});

test("Exchange tab mounts own gated swap panel, not Reown swap", async () => {
  const exchange = await readFile(new URL("../src/pages/Exchange.tsx", import.meta.url), "utf8");
  assert.match(exchange, /data-testid="exchange-swap-panel"/);
  assert.match(exchange, /<LetsExchangePanel/);
  assert.match(exchange, /walletAddress=\{address\}/);
  const panel = await readFile(new URL("../src/components/LetsExchangePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /Provider swap execution is gated OFF/);
  assert.match(panel, /A8 is not provider-listed/);
  assert.match(panel, /has no provider liquidity here/);
  // Token search + balances + quote comparison remain in the panel.
  assert.match(panel, /Search \$\{coins\.length\.toLocaleString\(\)\} coins/);
  assert.match(panel, /Supplier comparison/);
  assert.match(panel, /Available balance/);
});
