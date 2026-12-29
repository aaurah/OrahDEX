import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");

const E18 = 10n ** 18n;
const scale = (n) => BigInt(n) * E18;
const id = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));

// ESC-01/ESC-02: the DEPLOYED escrow's feeRecipient is immutable and its
// transfers are push-style. These tests pin the exact failure semantics
// the recovery procedure in docs/escrow-fee-refund-recovery.md relies on:
// failures are atomic (no partial accounting), cancellation while paused
// remains the exit, and nothing here changes the live contract.
describe("OrahDEXOrderbookEscrow fee/refund availability (ESC-01/02)", function () {
  async function setup(feeRecipientAddress) {
    const [deployer, seller, buyer, feeRecipient, relayer] = await ethers.getSigners();
    const base = await (await ethers.getContractFactory("TestToken")).deploy();
    const escrow = await (await ethers.getContractFactory("OrahDEXOrderbookEscrow"))
      .deploy(feeRecipientAddress ?? feeRecipient.address, 10, relayer.address);
    await escrow.unpause();
    await base.mint(seller.address, scale(20));
    await base.connect(seller).approve(escrow.target, scale(10));
    const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    const sellerNonce = id("esc-seller");
    const buyerNonce = id("esc-buyer");
    await escrow.connect(seller).openOrder(
      sellerNonce, 1, base.target, ethers.ZeroAddress, scale(10), 0, 2n * E18, expiresAt);
    await escrow.connect(buyer).openOrder(
      buyerNonce, 0, base.target, ethers.ZeroAddress, scale(10), scale(30), 3n * E18,
      expiresAt, { value: scale(30) });
    return {
      deployer, seller, buyer, feeRecipient, relayer, base, escrow, expiresAt,
      sellerId: await escrow.deriveOrderId(seller.address, sellerNonce),
      buyerId: await escrow.deriveOrderId(buyer.address, buyerNonce),
    };
  }

  it("ESC-01 feeRecipient is immutable: no setter exists, owner cannot rotate it", async function () {
    const { escrow, feeRecipient, deployer } = await setup();
    assert.equal(await escrow.feeRecipient(), feeRecipient.address);
    const fns = escrow.interface.fragments
      .filter((f) => f.type === "function").map((f) => f.name);
    assert.ok(!fns.some((n) => /fee/i.test(n) && n !== "feeRecipient" && n !== "feeBps"),
      `unexpected fee mutator in ABI: ${fns.join(",")}`);
    // Ownership transfer does not move the fee destination either.
    await escrow.transferOwnership(deployer.address);
    assert.equal(await escrow.feeRecipient(), feeRecipient.address);
  });

  it("ESC-01/02 rejecting feeRecipient blocks settle atomically; paused cancel still refunds makers", async function () {
    const rejecter = await (await ethers.getContractFactory("RejectNativeReceiver")).deploy();
    const { seller, buyer, relayer, base, escrow, sellerId, buyerId } =
      await setup(rejecter.target);
    await assert.rejects(
      () => escrow.connect(relayer).settle(id("esc-fill"), buyerId, sellerId, scale(10), scale(22)));
    // Atomic: both orders untouched, all escrow still held.
    assert.equal((await escrow.orders(buyerId)).active, true);
    assert.equal((await escrow.orders(sellerId)).active, true);
    assert.equal(await base.balanceOf(escrow.target), scale(10));
    assert.equal(await ethers.provider.getBalance(escrow.target), scale(30));
    assert.equal(await escrow.settledFills(id("esc-fill")), false);
    // Recovery path: pause (halt) then makers cancel for full refunds.
    await escrow.pause();
    await escrow.connect(seller).cancel(sellerId);
    await escrow.connect(buyer).cancel(buyerId);
    assert.equal(await base.balanceOf(escrow.target), 0n);
    assert.equal(await ethers.provider.getBalance(escrow.target), 0n);
  });

  it("ESC-02 rejecting maker blocks its cancel and settle remainder; accepting again recovers", async function () {
    const [deployer, seller, , feeRecipient, relayer] = await ethers.getSigners();
    const base = await (await ethers.getContractFactory("TestToken")).deploy();
    const escrow = await (await ethers.getContractFactory("OrahDEXOrderbookEscrow"))
      .deploy(feeRecipient.address, 10, relayer.address);
    await escrow.unpause();
    const maker = await (await ethers.getContractFactory("EscrowMakerMock")).deploy();
    const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    const buyerNonce = id("esc-mock-buyer");
    // Buyer escrows 30 ETH for 10 base at limit 3; a fill at 22 leaves an
    // 8 ETH remainder refund to the maker inside settle.
    await maker.openBuy(escrow.target, buyerNonce, base.target, scale(10), scale(30),
      3n * E18, expiresAt, { value: scale(30) });
    const buyerId = await escrow.deriveOrderId(maker.target, buyerNonce);
    await base.mint(seller.address, scale(10));
    await base.connect(seller).approve(escrow.target, scale(10));
    const sellerNonce = id("esc-mock-seller");
    await escrow.connect(seller).openOrder(
      sellerNonce, 1, base.target, ethers.ZeroAddress, scale(10), 0, 2n * E18, expiresAt);
    const sellerId = await escrow.deriveOrderId(seller.address, sellerNonce);

    await maker.setAcceptsNative(false);
    // Settle reverts on the remainder refund; accounting unchanged.
    await assert.rejects(
      () => escrow.connect(relayer).settle(id("esc-mock-fill"), buyerId, sellerId, scale(10), scale(22)));
    assert.equal((await escrow.orders(buyerId)).active, true);
    assert.equal((await escrow.orders(buyerId)).remainingEscrowAmount, scale(30));
    // Cancel also reverts while the maker rejects; order stays active
    // (refund is not lost, it is simply not yet payable to this maker).
    await assert.rejects(() => maker.cancel(escrow.target, buyerId));
    assert.equal((await escrow.orders(buyerId)).active, true);
    // Recovery: maker accepts again, cancel pays the full escrow.
    await maker.setAcceptsNative(true);
    await maker.cancel(escrow.target, buyerId);
    assert.equal((await escrow.orders(buyerId)).active, false);
    assert.equal(await ethers.provider.getBalance(maker.target), scale(30));
    await escrow.connect(seller).cancel(sellerId);
    assert.equal(await ethers.provider.getBalance(escrow.target), 0n);
    void deployer;
  });

  it("ESC-02 fee-on-transfer token is refused at open and cannot strand accounting at settle/cancel", async function () {
    const [, seller, buyer, feeRecipient, relayer, collector] = await ethers.getSigners();
    const fot = await (await ethers.getContractFactory("FeeOnTransferToken"))
      .deploy(collector.address);
    const escrow = await (await ethers.getContractFactory("OrahDEXOrderbookEscrow"))
      .deploy(feeRecipient.address, 10, relayer.address);
    await escrow.unpause();
    const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    await fot.mint(seller.address, scale(20));
    await fot.connect(seller).approve(escrow.target, scale(20));
    // Fee on at open: exact-receive check refuses the order entirely.
    await fot.setFeeBps(100);
    await assert.rejects(() => escrow.connect(seller).openOrder(
      id("esc-fot-1"), 1, fot.target, ethers.ZeroAddress, scale(10), 0, 2n * E18, expiresAt));
    // Fee off: order opens; fee switched on afterwards blocks settle and
    // cancel atomically (exact-send check), fee off again recovers.
    await fot.setFeeBps(0);
    const sellerNonce = id("esc-fot-seller");
    const buyerNonce = id("esc-fot-buyer");
    await escrow.connect(seller).openOrder(
      sellerNonce, 1, fot.target, ethers.ZeroAddress, scale(10), 0, 2n * E18, expiresAt);
    await escrow.connect(buyer).openOrder(
      buyerNonce, 0, fot.target, ethers.ZeroAddress, scale(10), scale(30), 3n * E18,
      expiresAt, { value: scale(30) });
    const sellerId = await escrow.deriveOrderId(seller.address, sellerNonce);
    const buyerId = await escrow.deriveOrderId(buyer.address, buyerNonce);
    await fot.setFeeBps(100);
    await assert.rejects(
      () => escrow.connect(relayer).settle(id("esc-fot-fill"), buyerId, sellerId, scale(10), scale(22)));
    await assert.rejects(() => escrow.connect(seller).cancel(sellerId));
    assert.equal((await escrow.orders(sellerId)).remainingEscrowAmount, scale(10));
    assert.equal(await fot.balanceOf(escrow.target), scale(10));
    await fot.setFeeBps(0);
    await escrow.connect(seller).cancel(sellerId);
    await escrow.connect(buyer).cancel(buyerId);
    assert.equal(await fot.balanceOf(escrow.target), 0n);
    assert.equal(await ethers.provider.getBalance(escrow.target), 0n);
  });
});
