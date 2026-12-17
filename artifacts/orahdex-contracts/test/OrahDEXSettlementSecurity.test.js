import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");
const E18 = 10n ** 18n;
const id = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));

async function deployToken(name = "TestToken", ...args) {
  return (await ethers.getContractFactory(name)).deploy(...args);
}

describe("Recipient-bound settlement contracts", function () {
  it("fixes the generic escrow payout recipient at deposit time and prevents replay", async function () {
    const [relayer, depositor, recipient, attacker] = await ethers.getSigners();
    const token = await deployToken();
    const escrow = await (await ethers.getContractFactory("OrahDEXEscrow")).deploy(relayer.address);
    const orderId = id("recipient-bound-escrow");
    const amount = 12n * E18;

    await token.transfer(depositor.address, amount);
    await token.connect(depositor).approve(escrow.target, amount);
    await escrow.connect(depositor)["lockERC20(bytes32,address,uint256,address)"](
      orderId, token.target, amount, recipient.address,
    );

    assert.equal(await token.balanceOf(escrow.target), amount);
    const legacyReader = new ethers.Contract(
      escrow.target,
      ["function deposits(bytes32) view returns (address depositor, address token, uint256 amount, uint64 lockedAt, bool released)"],
      relayer,
    );
    const legacyDepositView = await legacyReader.deposits(orderId);
    assert.equal(legacyDepositView.depositor, depositor.address);
    assert.equal(legacyDepositView.token, token.target);
    assert.equal(legacyDepositView.amount, amount);
    assert.equal(await escrow.interface.fragments.some(
      (fragment) => fragment.type === "function" && fragment.format("sighash") === "release(bytes32,address)",
    ), false, "relayer ABI must not accept a caller-selected recipient");

    await assert.rejects(
      () => escrow.connect(depositor)["lockERC20(bytes32,address,uint256)"](id("unbound"), token.target, amount),
      /zero recipient/,
    );
    await assert.rejects(
      () => escrow.connect(depositor)["lockETH(bytes32)"](id("unbound-native"), { value: 1n }),
      /zero recipient/,
    );

    await escrow.connect(relayer).release(orderId);
    assert.equal(await token.balanceOf(recipient.address), amount);
    assert.equal(await token.balanceOf(attacker.address), 0n);
    await assert.rejects(() => escrow.connect(relayer).release(orderId), /already settled/);
    assert.equal((await escrow.getDeposit(orderId)).released, true);
  });

  it("rejects fee-on-transfer deposits and rolls back payout state on inexact transfers", async function () {
    const [relayer, depositor, recipient] = await ethers.getSigners();
    const token = await deployToken("FeeOnTransferToken", relayer.address);
    const escrow = await (await ethers.getContractFactory("OrahDEXEscrow")).deploy(relayer.address);
    const amount = 10n * E18;
    const orderId = id("exact-transfer-escrow");

    await token.transfer(depositor.address, amount * 2n);
    await token.connect(depositor).approve(escrow.target, amount * 2n);
    await token.setFeeBps(100);
    await assert.rejects(
      () => escrow.connect(depositor)["lockERC20(bytes32,address,uint256,address)"](
        orderId, token.target, amount, recipient.address,
      ),
      /inexact token deposit/,
    );
    assert.equal(await token.balanceOf(escrow.target), 0n);

    await token.setFeeBps(0);
    await escrow.connect(depositor)["lockERC20(bytes32,address,uint256,address)"](
      orderId, token.target, amount, recipient.address,
    );
    await token.setFeeBps(100);
    await assert.rejects(() => escrow.connect(relayer).release(orderId), /inexact token payout/);
    assert.equal((await escrow.getDeposit(orderId)).released, false);
    assert.equal(await token.balanceOf(escrow.target), amount);
    assert.equal(await token.balanceOf(recipient.address), 0n);
  });

  it("pays only the fixed HTLC recipient, enforces the secret, and prevents claim replay", async function () {
    const [sender, recipient, stranger] = await ethers.getSigners();
    const htlc = await (await ethers.getContractFactory("OrahDEXHTLC")).deploy();
    const orderId = id("fixed-recipient-htlc");
    const secret = ethers.id("htlc-secret");
    const secretHash = ethers.sha256(secret);
    const timelock = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    const amount = 2n * E18;
    const recipientBefore = await ethers.provider.getBalance(recipient.address);

    await htlc.connect(sender).lockETH(orderId, secretHash, recipient.address, timelock, { value: amount });
    await assert.rejects(() => htlc.connect(stranger).reveal(orderId, ethers.id("wrong-secret")), /Invalid secret/);
    await htlc.connect(stranger).reveal(orderId, secret);

    assert.equal(await ethers.provider.getBalance(recipient.address), recipientBefore + amount);
    assert.equal((await htlc.locks(orderId)).revealed, true);
    await assert.rejects(() => htlc.connect(stranger).reveal(orderId, secret), /Already revealed/);
    await assert.rejects(() => htlc.connect(sender).lockETH(orderId, secretHash, recipient.address, timelock, { value: amount }), /Lock ID already exists/);
  });

  it("requires sender-only refunds after the deadline", async function () {
    const [sender, recipient, stranger] = await ethers.getSigners();
    const htlc = await (await ethers.getContractFactory("OrahDEXHTLC")).deploy();
    const orderId = id("sender-refund-htlc");
    const secretHash = ethers.sha256(ethers.id("refund-secret"));
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 60);

    await htlc.connect(sender).lockETH(orderId, secretHash, recipient.address, deadline, { value: E18 });
    await assert.rejects(() => htlc.connect(stranger).refund(orderId), /Timelock not expired/);
    await ethers.provider.send("evm_increaseTime", [61]);
    await ethers.provider.send("evm_mine", []);
    await assert.rejects(() => htlc.connect(stranger).refund(orderId), /Only sender can refund/);
    await htlc.connect(sender).refund(orderId);
    assert.equal((await htlc.locks(orderId)).refunded, true);
    assert.equal(await ethers.provider.getBalance(htlc.target), 0n);
  });

  it("supports contract recipients and rolls back a rejected native payout", async function () {
    const [sender, stranger] = await ethers.getSigners();
    const htlc = await (await ethers.getContractFactory("OrahDEXHTLC")).deploy();
    const receiver = await (await ethers.getContractFactory("AcceptNativeReceiver")).deploy();
    const rejector = await (await ethers.getContractFactory("RejectNativeReceiver")).deploy();
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    const secret = ethers.id("contract-recipient-secret");
    const orderId = id("contract-recipient-htlc");

    await htlc.connect(sender).lockETH(orderId, ethers.sha256(secret), receiver.target, deadline, { value: E18 });
    await htlc.connect(stranger).reveal(orderId, secret);
    assert.equal(await receiver.received(), E18);

    const rejectedId = id("rejected-native-payout");
    const rejectedSecret = ethers.id("rejected-native-secret");
    await htlc.connect(sender).lockETH(
      rejectedId, ethers.sha256(rejectedSecret), rejector.target, deadline, { value: E18 },
    );
    await assert.rejects(
      () => htlc.connect(stranger).reveal(rejectedId, rejectedSecret),
      /Native payout failed/,
    );
    assert.equal((await htlc.locks(rejectedId)).revealed, false);
    assert.equal(await ethers.provider.getBalance(htlc.target), E18);
  });

  it("rejects fee-on-transfer HTLC funding and payout without changing lock state", async function () {
    const [owner, sender, recipient] = await ethers.getSigners();
    const token = await deployToken("FeeOnTransferToken", owner.address);
    const htlc = await (await ethers.getContractFactory("OrahDEXHTLC")).deploy();
    const amount = 5n * E18;
    const orderId = id("exact-transfer-htlc");
    const secret = ethers.id("token-secret");
    const timelock = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);

    await token.transfer(sender.address, amount);
    await token.connect(sender).approve(htlc.target, amount);
    await token.setFeeBps(100);
    await assert.rejects(
      () => htlc.connect(sender).lockToken(orderId, ethers.sha256(secret), token.target, amount, recipient.address, timelock),
      /Inexact token deposit/,
    );
    assert.equal(await token.balanceOf(htlc.target), 0n);

    await token.setFeeBps(0);
    await htlc.connect(sender).lockToken(orderId, ethers.sha256(secret), token.target, amount, recipient.address, timelock);
    await token.setFeeBps(100);
    await assert.rejects(() => htlc.connect(sender).reveal(orderId, secret), /Inexact token payout/);
    assert.equal((await htlc.locks(orderId)).revealed, false);
    assert.equal(await token.balanceOf(htlc.target), amount);
    assert.equal(await token.balanceOf(recipient.address), 0n);
  });
});
