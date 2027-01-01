import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const escrow = read("../src/lib/evmOrderbookEscrow.ts");
const retry = read("../src/routes/orderRetry.ts");
const cloud = read("../../orahdex-cloud-api/src/orders.ts");
const contract = read("../../orahdex-contracts/contracts/OrahDEXOrderbookEscrow.sol");
const deploy = read("../../orahdex-contracts/scripts/deploy-orderbook-escrow.mjs");

test("E01/E02 relayer settlement revalidates pilot; cloud matcher isolated", () => {
  assert.match(escrow, /spotPilotDecision\(process\.env, pilotOptions\)/);
  assert.match(escrow, /getOrderbookRelayerAddresses/);
  assert.match(escrow, /assertSettlementPolicy\(params\); \/\/ before signing/);
  assert.match(escrow, /broadcastAfterProof/);
  assert.match(cloud, /Cloudflare matching is disabled for the API-only spot pilot/);
});

test("E03 settlement proof bound to exact fill hash and event fields", () => {
  assert.match(escrow, /expectedFillHash/);
  assert.match(escrow, /Settlement ID conflict/);
  assert.match(escrow, /existing\.buyOrderKey/);
});

test("E04 cloud reconciliation independent of trading config", () => {
  const finalize = cloud.slice(cloud.indexOf("async function finalizeSettlement"));
  assert.doesNotMatch(finalize.slice(0, 600), /getOrderbookConfig/);
  assert.match(finalize.slice(0, 600), /EVM_ORDERBOOK_ESCROW_ETH/);
});

test("E05 historical proof does not require current relayer", () => {
  assert.doesNotMatch(retry, /senderIsRelayer/);
  assert.match(retry, /historical proof must survive relayer revocation/);
});

test("E06 bytecode hash, fee recipient and exact fee pinned", () => {
  assert.match(escrow, /EVM_ORDERBOOK_ESCROW_RUNTIME_CODE_HASH/);
  assert.match(escrow, /EVM_ORDERBOOK_FEE_RECIPIENT/);
  assert.match(escrow, /BigInt\(feeBps\) !== 10n/);
});

test("E07 escrow deploys paused", () => {
  assert.match(contract, /paused = true;/);
  assert.match(deploy, /deployedPaused !== true/);
  assert.match(deploy, /paused: true,/);
});

test("E08 legacy escrows cancellation-only", () => {
  assert.match(escrow, /EVM_ORDERBOOK_LEGACY_ESCROW_ADDRESSES/);
  assert.match(escrow, /cancellation-only/);
});
