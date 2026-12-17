import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");
const solc = require("solc");
const ENTRY_POINT = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";
const testDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(testDir, "../../../");

function compileRootSafetyContracts() {
  const rootSources = [
    "contracts/OrahAccount.sol",
    "contracts/OrahCrossChainHook.sol",
    "contracts/test/OrahCrossChainHookHarness.sol",
    "contracts/test/MockHookToken.sol",
  ];
  const sources = Object.fromEntries(rootSources.map((relativePath) => [
    relativePath,
    { content: readFileSync(path.join(workspaceRoot, relativePath), "utf8") },
  ]));
  const input = {
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input), {
    import(importPath) {
      try {
        const resolved = require.resolve(importPath, {
          paths: [path.resolve(testDir, "..")],
        });
        return { contents: readFileSync(resolved, "utf8") };
      } catch (error) {
        return { error: `Could not resolve ${importPath}: ${error.message}` };
      }
    },
  }));
  const errors = (output.errors ?? []).filter((error) => error.severity === "error");
  assert.deepEqual(errors, [], errors.map((error) => error.formattedMessage).join("\n"));
  return output.contracts;
}

const rootArtifacts = compileRootSafetyContracts();

async function deployRoot(source, contractName, signer, ...args) {
  const artifact = rootArtifacts[source][contractName];
  const factory = new ethers.ContractFactory(artifact.abi, `0x${artifact.evm.bytecode.object}`, signer);
  return factory.deploy(...args);
}

async function makeUserOp(account, callData, signature = "0x") {
  return {
    sender: account.target,
    nonce: 0n,
    initCode: "0x",
    callData,
    callGasLimit: 1_000_000n,
    verificationGasLimit: 1_000_000n,
    preVerificationGas: 50_000n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    paymasterAndData: "0x",
    signature,
  };
}

async function entryPointSigner() {
  await ethers.provider.send("hardhat_impersonateAccount", [ENTRY_POINT]);
  await ethers.provider.send("hardhat_setBalance", [ENTRY_POINT, "0x1000000000000000000"]);
  return ethers.getSigner(ENTRY_POINT);
}

describe("OrahAccount session-key authorization", function () {
  it("requires exact target, exact selector, canonical calldata, and a native-value cap", async function () {
    const [owner, session, target, otherTarget] = await ethers.getSigners();
    const account = await deployRoot("contracts/OrahAccount.sol", "OrahAccount", owner);
    await account.initialize(owner.address);
    const selector = "0x12345678";
    await account.connect(owner).setSessionKey(session.address, target.address, selector, 1n, 3600);
    const entryPoint = await entryPointSigner();
    const hash = ethers.keccak256(ethers.toUtf8Bytes("canonical session user operation"));

    async function validate(callData) {
      const signature = await session.signMessage(ethers.getBytes(hash));
      return account.connect(entryPoint).validateUserOp.staticCall(
        await makeUserOp(account, callData, signature), hash, 0n,
      );
    }

    const validCall = account.interface.encodeFunctionData("execute", [target.address, 1n, selector]);
    assert.equal(await validate(validCall), 0n);

    const excessiveValue = account.interface.encodeFunctionData("execute", [target.address, 2n, selector]);
    assert.equal(await validate(excessiveValue), 1n);
    const wrongTarget = account.interface.encodeFunctionData("execute", [otherTarget.address, 1n, selector]);
    assert.equal(await validate(wrongTarget), 1n);
    const wrongSelector = account.interface.encodeFunctionData("execute", [target.address, 0n, "0xdeadbeef"]);
    assert.equal(await validate(wrongSelector), 1n);

    const offsetStart = 2 + (4 + 32 + 32) * 2;
    const nonCanonicalOffset =
      validCall.slice(0, offsetStart) +
      ethers.zeroPadValue("0x0100", 32).slice(2) +
      validCall.slice(offsetStart + 64);
    assert.equal(await validate(nonCanonicalOffset), 1n);
    assert.equal(await validate(`${validCall}00`), 1n);

    await ethers.provider.send("hardhat_stopImpersonatingAccount", [ENTRY_POINT]);
  });

  it("rejects wildcard session scopes and expired keys", async function () {
    const [owner, session, target] = await ethers.getSigners();
    const account = await deployRoot("contracts/OrahAccount.sol", "OrahAccount", owner);
    await account.initialize(owner.address);
    await assert.rejects(
      () => account.connect(owner).setSessionKey(session.address, ethers.ZeroAddress, "0x12345678", 0n, 3600),
      /zero session target/,
    );
    await assert.rejects(
      () => account.connect(owner).setSessionKey(session.address, target.address, "0x00000000", 0n, 3600),
      /zero session selector/,
    );

    await account.connect(owner).setSessionKey(session.address, target.address, "0x12345678", 0n, 1);
    await ethers.provider.send("evm_increaseTime", [2]);
    await ethers.provider.send("evm_mine", []);
    const entryPoint = await entryPointSigner();
    const hash = ethers.keccak256(ethers.toUtf8Bytes("expired session user operation"));
    const callData = account.interface.encodeFunctionData("execute", [target.address, 0n, "0x12345678"]);
    const signature = await session.signMessage(ethers.getBytes(hash));
    const result = await account.connect(entryPoint).validateUserOp.staticCall(
      await makeUserOp(account, callData, signature), hash, 0n,
    );
    assert.equal(result, 1n);
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [ENTRY_POINT]);
  });
});

describe("OrahCrossChainHook legacy safety gates", function () {
  it("blocks new cross-chain messages and has no permissionless receive entrypoint", async function () {
    const [owner, endpoint, remote, sender] = await ethers.getSigners();
    const hook = await deployRoot(
      "contracts/OrahCrossChainHook.sol",
      "OrahCrossChainHook",
      owner,
      endpoint.address,
      ethers.ZeroAddress,
      ethers.ZeroAddress,
    );
    const token = await deployRoot("contracts/test/MockHookToken.sol", "MockHookToken", owner);
    const payload = {
      orderId: ethers.keccak256(ethers.toUtf8Bytes("disabled-cross-chain-order")),
      sender: sender.address,
      recipient: owner.address,
      tokenIn: token.target,
      tokenOut: token.target,
      amountIn: 1n,
      minAmountOut: 1n,
      deadline: BigInt((await ethers.provider.getBlock("latest")).timestamp + 600),
      path: [token.target, token.target],
    };

    assert.equal(await hook.CROSS_CHAIN_SETTLEMENT_ENABLED(), false);
    assert.equal(
      hook.interface.fragments.some((fragment) => fragment.type === "function" && fragment.name === "receiveSwap"),
      false,
    );
    await assert.rejects(() => hook.connect(sender).sendCrossSwap(0, 1, payload), /settlement disabled/);

    const remoteBytes = ethers.solidityPacked(["address"], [remote.address]);
    await hook.connect(owner).setTrustedRemoteLZ(1, remoteBytes);
    await assert.rejects(
      () => hook.connect(endpoint).lzReceive(1, remoteBytes, 0, "0x"),
      /settlement disabled/,
    );
    await assert.rejects(() => hook.connect(sender).refund(payload.orderId), /no locked order/);
  });

  it("authorizes legacy refunds only for the sender and only after the stored deadline", async function () {
    const [owner, sender, stranger, endpoint] = await ethers.getSigners();
    const hook = await deployRoot(
      "contracts/test/OrahCrossChainHookHarness.sol",
      "OrahCrossChainHookHarness",
      owner,
      endpoint.address,
    );
    const token = await deployRoot("contracts/test/MockHookToken.sol", "MockHookToken", owner);
    const orderId = ethers.keccak256(ethers.toUtf8Bytes("legacy-refund"));
    const amount = 7n;
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 60);

    await token.mint(hook.target, amount);
    await hook.seedLock(orderId, token.target, amount, sender.address, deadline);
    await assert.rejects(() => hook.connect(stranger).refund(orderId), /only sender can refund/);
    await assert.rejects(() => hook.connect(sender).refund(orderId), /refund deadline not reached/);
    await ethers.provider.send("evm_increaseTime", [61]);
    await ethers.provider.send("evm_mine", []);
    await hook.connect(sender).refund(orderId);

    assert.equal(await token.balanceOf(sender.address), amount);
    assert.equal(await token.balanceOf(hook.target), 0n);
    assert.equal(await hook.processedOrders(orderId), true);
    await assert.rejects(() => hook.connect(sender).refund(orderId), /no locked order/);
  });
});
