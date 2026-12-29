import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerSwapPreflight } from "../src/lib/providerSwapPreflight.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const app = read("../src/app.ts");
const preview = read("../src/lib/githubPreviewAccess.ts");
const markets = read("../src/routes/markets.ts");
const bridge = read("../src/routes/bridgeAgg.ts");
const universal = read("../src/routes/universalLiquidity.ts");
const admin = read("../src/routes/admin.ts");

test("catalog pagination headers exposed cross-origin", () => {
  for (const src of [app, preview]) {
    assert.match(src, /"X-Total-Count", "X-Limit", "X-Offset"/);
  }
});

test("markets quote filter pushed to DB with bounded cache keys", () => {
  assert.match(markets, /inArray\(marketsTable\.quoteAsset, quoteFilterList\)/);
  assert.match(markets, /quote:\$\{quoteFilterList\.join/);
  assert.match(markets, /allowedTypes\.has\(t\)/);
  assert.match(markets, /\.slice\(0, 16\)/);
});

test("provider preflight env scope never claims flip readiness", () => {
  const full = providerSwapPreflight({
    PROVIDER_SWAP_EXECUTION_ENABLED: "false",
    TRADING_KILL_SWITCH: "false",
    PROVIDER_SWAP_WALLET_ALLOWLIST: "0x1111111111111111111111111111111111111111",
    PROVIDER_SWAP_ROUTE_ALLOWLIST: "simpleswap:ETH/ETH>USDT/ETH",
    BUILD_COMMIT_SHA: "abcdef1234567",
    SIMPLESWAP_API_KEY: "present-name-only-fixture",
  });
  assert.equal(full.envReadyToEnable, true);
  assert.equal(full.schemaVerified, false);
  assert.equal(full.flipReady, false);
  assert.equal(full.readyToEnableScope, "env_only");
  assert.match(admin, /configurationReady: preflight\.configurationReady === true &&\s+journalSchema\.schemaReady === true/);
});

test("compare quotes journal is best-effort and non-actionable", () => {
  assert.match(universal, /quoteJournal/);
  assert.match(universal, /status: "unavailable", actionable: false/);
  assert.doesNotMatch(universal, /Quote journal is unavailable; no actionable quote was returned/);
  assert.match(universal, /liveExecutionEnabled: false/);
});

test("bridge Socket configured truth names only, execution off", () => {
  assert.match(bridge, /bridgeProviderStatus/);
  assert.match(bridge, /SOCKET_API_KEY is not configured/);
  assert.match(bridge, /executionAvailable: false/);
  assert.doesNotMatch(bridge, /SOCKET_API_KEY\s*=\s*"/);
});
