import assert from "node:assert/strict";
import test from "node:test";
import { FIAT_SELL_PILOT_COVERED, isFiatSellAvailable } from "../src/lib/fiatSellPolicy.ts";

test("readiness denial, including a live kill switch, blocks fiat sell", () => {
  assert.equal(isFiatSellAvailable({ spotPilotAllowed: false }), false);
});

test("spot-pilot permission cannot enable fiat sell until that route is covered", () => {
  assert.equal(FIAT_SELL_PILOT_COVERED, false);
  assert.equal(isFiatSellAvailable({ spotPilotAllowed: true }), false);
});
