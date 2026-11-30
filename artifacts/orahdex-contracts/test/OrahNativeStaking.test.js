import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");

const E18 = 10n ** 18n;
const amount = (n) => BigInt(n) * E18;
const FEE_RECIPIENT = "0x67C7f23eE49B6417661748F23F743C0B274039e2";
const DAY = 24 * 60 * 60;

async function setup({ fundRewards = true } = {}) {
  const [owner, staker, stranger] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("TestToken");
  const token = await Token.deploy();
  const Staking = await ethers.getContractFactory("OrahNativeStaking");
  const staking = await Staking.deploy();

  await staking.configurePool(token.target, 30, 1_000, true);
  if (fundRewards) {
    await token.approve(staking.target, amount(1_000));
    await staking.fundRewards(token.target, amount(1_000));
  }
  await token.transfer(staker.address, amount(2_000));
  await token.connect(staker).approve(staking.target, amount(1_000));

  return { owner, staker, stranger, token, staking };
}

async function matureThirtyDays() {
  await ethers.provider.send("evm_increaseTime", [30 * DAY]);
  await ethers.provider.send("evm_mine", []);
}

describe("OrahNativeStaking", function () {
  it("sends 0.30% of matured rewards to the fixed recipient, not from principal", async function () {
    const { staker, token, staking } = await setup();
    const principal = amount(1_000);
    const feeRecipient = await ethers.getSigner(FEE_RECIPIENT);

    await staking.connect(staker).stake(token.target, principal, 30);
    await matureThirtyDays();

    const positionId = 1;
    const grossReward = await staking.grossReward(positionId);
    const expectedFee = (grossReward * 30n) / 10_000n;
    const expectedNet = grossReward - expectedFee;
    const userBefore = await token.balanceOf(staker.address);
    const feeBefore = await token.balanceOf(FEE_RECIPIENT);

    await staking.connect(staker).claimRewards(positionId);

    assert.equal(await token.balanceOf(FEE_RECIPIENT), feeBefore + expectedFee);
    assert.equal(await token.balanceOf(staker.address), userBefore + expectedNet);
    assert.equal(await staking.availableRewardBalance(token.target), amount(1_000) - grossReward);

    const contractBalanceBeforePrincipalWithdrawal = await token.balanceOf(staking.target);
    await staking.connect(staker).withdrawPrincipal(positionId);
    assert.equal(await token.balanceOf(staker.address), userBefore + expectedNet + principal);
    assert.equal(
      await token.balanceOf(staking.target),
      contractBalanceBeforePrincipalWithdrawal - principal,
    );
    assert.equal(await staking.FEE_RECIPIENT(), FEE_RECIPIENT);
  });

  it("lets a matured staker withdraw principal even when reward reserves are empty", async function () {
    const { staker, token, staking } = await setup({ fundRewards: false });
    const principal = amount(500);

    await staking.connect(staker).stake(token.target, principal, 30);
    await matureThirtyDays();

    await staking.connect(staker).withdrawPrincipal(1);
    assert.equal(await token.balanceOf(staker.address), amount(2_000));
    await assert.rejects(() => staking.connect(staker).claimRewards(1));
  });

  it("blocks early withdrawals and reward claims", async function () {
    const { staker, token, staking } = await setup();
    await staking.connect(staker).stake(token.target, amount(100), 30);

    await assert.rejects(() => staking.connect(staker).withdrawPrincipal(1));
    await assert.rejects(() => staking.connect(staker).claimRewards(1));
  });

  it("does not let another wallet withdraw or claim a position", async function () {
    const { staker, stranger, token, staking } = await setup();
    await staking.connect(staker).stake(token.target, amount(100), 30);
    await matureThirtyDays();

    await assert.rejects(() => staking.connect(stranger).withdrawPrincipal(1));
    await assert.rejects(() => staking.connect(stranger).claimRewards(1));
  });

  it("rejects unsupported lock periods and unauthorized pool changes", async function () {
    const { stranger, token, staking } = await setup();
    await assert.rejects(() => staking.configurePool(token.target, 45, 1_000, true));
    await assert.rejects(() => staking.connect(stranger).configurePool(token.target, 30, 2_000, true));
    assert.equal((await staking.pools(token.target, 30)).annualRateBps, 1_000n);
  });
});
