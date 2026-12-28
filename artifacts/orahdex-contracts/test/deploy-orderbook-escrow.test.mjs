import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadArtifact,
  loadVerifiedDeploymentInputs,
  shouldBroadcastDeployment,
  verifyPinnedArtifact,
} from "../scripts/deploy-orderbook-escrow.mjs";

const fallbackPath = new URL("../deployments/orderbook-escrow-precompiled.json", import.meta.url);

test("approved precompiled artifact loads only after its bytecode pin matches", () => {
  const artifact = loadArtifact("/missing-hardhat-artifact.json", fallbackPath.pathname);
  assert.equal(verifyPinnedArtifact(artifact), artifact);
});

test("a mismatched primary artifact is rejected instead of falling back", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "orahdex-artifact-test-"));
  const primary = path.join(dir, "hardhat.json");
  const fallback = fallbackPath.pathname;
  try {
    writeFileSync(primary, JSON.stringify({ bytecode: "0x60016000" }));
    assert.throws(() => loadArtifact(primary, fallback), /bytecode hash mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("artifact verification fails before the deployer-key accessor is read", () => {
  let keyRead = false;
  const env = Object.defineProperty({}, "DEPLOYER_PRIVATE_KEY", {
    get() {
      keyRead = true;
      throw new Error("key accessor must not run before artifact verification");
    },
  });
  assert.throws(
    () => loadVerifiedDeploymentInputs({
      artifactLoader: () => verifyPinnedArtifact({ bytecode: "0x60016000" }),
      env,
    }),
    /bytecode hash mismatch/,
  );
  assert.equal(keyRead, false);
});

test("valid pinned artifact is loaded before the signer-key accessor is read", () => {
  const artifact = loadArtifact("/missing-hardhat-artifact.json", fallbackPath.pathname);
  let artifactLoaded = false;
  const env = Object.defineProperty({}, "DEPLOYER_PRIVATE_KEY", {
    get() {
      assert.equal(artifactLoaded, true);
      return "unit-test-only-not-a-secret";
    },
  });
  const inputs = loadVerifiedDeploymentInputs({
    artifactLoader: () => {
      artifactLoaded = true;
      return artifact;
    },
    env,
  });
  assert.equal(inputs.artifact, artifact);
  assert.equal(typeof inputs.privateKey, "string");
});

test("deployment defaults to local-only dry-run until broadcast is explicitly approved", () => {
  assert.equal(shouldBroadcastDeployment({}), false);
  assert.equal(shouldBroadcastDeployment({ EVM_ORDERBOOK_DEPLOY_BROADCAST: "false" }), false);
  assert.equal(shouldBroadcastDeployment({ EVM_ORDERBOOK_DEPLOY_BROADCAST: "true" }), true);
});

test("the broadcast gate precedes RPC and signer access in the deployment entrypoint", () => {
  const script = readFileSync(new URL("../scripts/deploy-orderbook-escrow.mjs", import.meta.url), "utf8");
  const gate = script.indexOf("const broadcastApproved = shouldBroadcastDeployment(process.env)");
  const dryRun = script.indexOf("if (!broadcastApproved)");
  const signer = script.indexOf("loadVerifiedDeploymentInputs()");
  const rpc = script.indexOf('rpc("eth_chainId")');
  assert.ok(gate >= 0 && dryRun > gate && signer > dryRun && rpc > signer);
});
