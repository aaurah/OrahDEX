import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const adminRoute = await readFile(
  new URL("../src/routes/admin.ts", import.meta.url),
  "utf8",
);
const trackerComponent = await readFile(
  new URL("../../bsv-dex/src/pages/admin/EvmOrderbookRolloutTracker.tsx", import.meta.url),
  "utf8",
);
const integrationsPage = await readFile(
  new URL("../../bsv-dex/src/pages/admin/Integrations.tsx", import.meta.url),
  "utf8",
);

const rolloutStart = adminRoute.indexOf('const EVM_ORDERBOOK_ROLLOUT_SETTING_PREFIX');
const rolloutEnd = adminRoute.indexOf('router.get(["/evm/filter-fn"', rolloutStart);
assert.ok(rolloutStart >= 0 && rolloutEnd > rolloutStart, "rollout tracker routes must be present");
const rolloutRoutes = adminRoute.slice(rolloutStart, rolloutEnd);

test("rollout tracker reads and writes require admin authentication", () => {
  assert.match(
    rolloutRoutes,
    /router\.get\("\/security-vault\/evm-orderbook-rollout", requireAdminToken/,
  );
  assert.match(
    rolloutRoutes,
    /router\.put\("\/security-vault\/evm-orderbook-rollout\/gates\/:gateId", requireAdminToken/,
  );
});

test("rollout tracker persists only its isolated progress keys", () => {
  assert.match(rolloutRoutes, /admin_evm_orderbook_rollout::/);
  assert.match(rolloutRoutes, /platformSettingsTable\.key, settingKeys/);
  assert.match(rolloutRoutes, /status !== "not_started" && status !== "verified" && status !== "blocked"/);
  assert.doesNotMatch(rolloutRoutes, /EVM_ORDERBOOK_MATCHING_ENABLED|EVM_ORDERBOOK_ESCROW_ENABLED/);
});

test("verified rollout gates follow the prerequisite sequence", () => {
  assert.match(rolloutRoutes, /status === "verified" && gate\.prerequisite/);
  assert.match(rolloutRoutes, /status !== "verified"[\s\S]*verifiedDescendant/);
  assert.match(rolloutRoutes, /canVerify:/);
  assert.match(rolloutRoutes, /canReset:/);
});

test("admin UI uses the real persisted API and clearly labels tracker-only actions", () => {
  assert.match(trackerComponent, /adminFetch\("\/api\/admin\/security-vault\/evm-orderbook-rollout"/);
  assert.match(trackerComponent, /method: "PUT"/);
  assert.match(trackerComponent, /Preview and production trackers are stored separately/);
  assert.match(trackerComponent, /This tracker only records your manual progress/);
  assert.match(trackerComponent, /data-testid=\{`button-rollout-verify-\$\{gate\.id\}`\}/);
  assert.match(integrationsPage, /<EvmOrderbookRolloutTracker \/>/);
});
