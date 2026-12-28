import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");
const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(
  path.join(here, "..", "deployments", "wallet-owned-evm-manifest.json"),
  "utf8",
));
const deployment = JSON.parse(readFileSync(
  path.join(here, "..", "deployments", "orderbook-1.json"),
  "utf8",
));
const contractSource = readFileSync(
  path.join(here, "..", "contracts", "OrahDEXOrderbookEscrow.sol"),
  "utf8",
);
const deployScript = readFileSync(
  path.join(here, "..", "scripts", "deploy-orderbook-escrow.mjs"),
  "utf8",
);

describe("wallet-owned EVM deployment manifest", function () {
  it("records the existing Ethereum orderbook fee recipient and exact deployment", function () {
    const ethereum = manifest.networks.find((entry) => entry.chainId === 1);
    assert.equal(ethereum.orderbook.address, deployment.address);
    assert.equal(ethereum.orderbook.feeRecipient.toLowerCase(), manifest.intendedFeeRecipientAndDeployer.toLowerCase());
    assert.equal(ethereum.orderbook.feeBps, 10);
    assert.equal(ethereum.orderbook.deploymentTxHash, deployment.deploymentTxHash);
    assert.equal(deployment.status, "deployed_paused_verified");
    assert.equal(deployment.paused, true);
    assert.equal(deployment.supersedes, "0x50ca6cebad36bddc73752ad4f0ab6401a1625ed9");
  });

  it("keeps every other EVM orderbook route disabled until deployed and verified", function () {
    for (const entry of manifest.networks.filter((network) => network.chainId !== 1)) {
      assert.equal(entry.orderbook.tradingEnabled, false, `${entry.network} must remain disabled`);
    }
    for (const entry of manifest.networks) {
      if (entry.genericEscrow) assert.equal(entry.genericEscrow.orderbookCompatible, false);
    }
  });

  it("does not give a privileged owner control over escrowed funds", function () {
    // Owner may rotate relayers and pause opening/settlement, but cannot
    // change the fee recipient or redirect escrow; maker cancel is unpaused.
    assert.doesNotMatch(contractSource, /function\s+(setFeeRecipient|setFeeBps|setOwner)\s*\(/);
    assert.match(contractSource, /address public immutable feeRecipient/);
    assert.match(contractSource, /msg\.sender != order\.maker/);
    assert.match(contractSource, /if \(!isRelayer\[msg\.sender\]\) revert Unauthorized/);
  });

  it("requires the specified wallet for future deployment and an explicit broadcast opt-in", function () {
    assert.match(deployScript, /wallet\.address\.toLowerCase\(\) !== REQUIRED_WALLET\.toLowerCase\(\)/);
    assert.match(deployScript, /feeRecipient\.toLowerCase\(\) !== REQUIRED_WALLET\.toLowerCase\(\)/);
    assert.match(deployScript, /export function shouldBroadcastDeployment\(env = process\.env\)/);
    assert.match(deployScript, /return env\.EVM_ORDERBOOK_DEPLOY_BROADCAST === "true"/);
    const gate = deployScript.indexOf("const broadcastApproved = shouldBroadcastDeployment(process.env)");
    const dryRun = deployScript.indexOf("if (!broadcastApproved)");
    const signer = deployScript.indexOf("loadVerifiedDeploymentInputs()");
    const rpc = deployScript.indexOf('rpc("eth_chainId")');
    assert.ok(gate >= 0 && dryRun > gate && signer > dryRun && rpc > signer);
  });

  it("accepts the requested fee wallet as immutable deployment configuration in local tests", async function () {
    const escrowFactory = await ethers.getContractFactory("OrahDEXOrderbookEscrow");
    const [, relayer] = await ethers.getSigners();
    const escrow = await escrowFactory.deploy(
      manifest.intendedFeeRecipientAndDeployer, 10, relayer.address,
    );
    await escrow.waitForDeployment();
    assert.equal(
      (await escrow.feeRecipient()).toLowerCase(),
      manifest.intendedFeeRecipientAndDeployer.toLowerCase(),
    );
    assert.equal(await escrow.feeBps(), 10n);
    assert.equal(await escrow.isRelayer(relayer.address), true);
    assert.equal(await escrow.paused(), true); // E07: deploys paused
  });
});
