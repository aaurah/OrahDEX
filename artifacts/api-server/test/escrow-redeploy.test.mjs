import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const exists = (p) => fs.existsSync(new URL(p, import.meta.url));
const deploy = read("../../orahdex-contracts/scripts/deploy-orderbook-escrow.mjs");
const superseded = JSON.parse(
  read("../../orahdex-contracts/deployments/orderbook-1.superseded-20261224.json"),
);
const replit = read("../../../.replit");

test("old escrow superseded, replacement active record paused", () => {
  assert.equal(superseded.status, "superseded");
  assert.equal(superseded.address, "0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9");
  assert.equal(
    superseded.feeRecipient,
    "0x67C7f23eE49B6417661748F23F743C0B274039e2",
  );
  const active = JSON.parse(read("../../orahdex-contracts/deployments/orderbook-1.json"));
  assert.equal(active.address, "0x70109f4319d2c1e2220d3e938f6002c4db608e2d");
  assert.equal(active.paused, true);
  assert.equal(active.supersedes, superseded.address);
  assert.equal(active.deploymentBlock, 26699492);
});

test("redeploy requires explicit superseded acknowledgement", () => {
  assert.match(deploy, /EVM_ORDERBOOK_SUPERSEDED_ACK/);
  assert.match(deploy, /orderbook-1\.superseded-20261224\.json/);
  assert.match(deploy, /superseded\.status !== "superseded"/);
  assert.match(deploy, /supersedes: SUPERSEDED_ESCROW/);
});

test("owner/fee wallet and distinct relayer pinned", () => {
  assert.match(
    deploy,
    /REQUIRED_WALLET = "0xEEEB1f1e14532E81151BF01355ef237AFAD47F15"/,
  );
  assert.match(
    deploy,
    /REQUIRED_RELAYER = "0x1b6eE849f0336c6891f3Be11b90eb3C7d778781A"/,
  );
  assert.match(deploy, /initialRelayer\.toLowerCase\(\) !== REQUIRED_RELAYER/);
  assert.match(deploy, /wallet\.address\.toLowerCase\(\) !== REQUIRED_WALLET/);
});

test("deploys paused and gates stay off", () => {
  assert.match(deploy, /deployedPaused !== true/);
  assert.match(deploy, /paused: true,/);
  assert.match(replit, /EVM_ORDERBOOK_ESCROW_ENABLED = "false"/);
  assert.match(replit, /EVM_ORDERBOOK_MATCHING_ENABLED = "false"/);
});

test("precompiled artifact fallback is hash-pinned, node-only script exists", async () => {
  const crypto = await import("node:crypto");
  const pre = JSON.parse(read("../../orahdex-contracts/deployments/orderbook-escrow-precompiled.json"));
  const digest = crypto.createHash("sha256").update(Buffer.from(pre.bytecode.slice(2), "hex")).digest("hex");
  assert.equal(digest, pre.bytecodeSha256);
  assert.ok(deploy.includes(`PRECOMPILED_BYTECODE_SHA256 = "${pre.bytecodeSha256}"`));
  assert.match(deploy, /orderbook-escrow-precompiled\.json/);
  assert.match(deploy, /bytecode hash mismatch; refusing deployment/);
  const pkg = JSON.parse(read("../../orahdex-contracts/package.json"));
  assert.equal(pkg.scripts["deploy:orderbook:ethereum:precompiled"], "node scripts/deploy-orderbook-escrow.mjs");
  assert.ok(Array.isArray(pre.abi) && pre.abi.length > 0);
  assert.match(pre.sourceSha256, /^[0-9a-f]{64}$/);
});
