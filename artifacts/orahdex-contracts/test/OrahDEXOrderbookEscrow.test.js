import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");

const E18 = 10n ** 18n;
const scale = (n) => BigInt(n) * E18;
const id = (text) => ethers.keccak256(ethers.toUtf8Bytes(text));

async function setup() {
  const [deployer, seller, buyer, feeRecipient, stranger, relayer, relayer2] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("TestToken");
  const base = await Token.deploy();
  const Escrow = await ethers.getContractFactory("OrahDEXOrderbookEscrow");
  const escrow = await Escrow.deploy(feeRecipient.address, 10, relayer.address);
  assert.equal(await escrow.paused(), true); // E07: deploys paused
  await escrow.unpause();
  await base.mint(seller.address, scale(20));
  await base.connect(seller).approve(escrow.target, scale(10));
  return { deployer, seller, buyer, feeRecipient, stranger, relayer, relayer2, base, escrow };
}

async function openA8EthPair({ seller, buyer, base, escrow, sellerId: sellerNonce, buyerId: buyerNonce, baseQty = scale(10) }) {
  const sellerId = await escrow.deriveOrderId(seller.address, sellerNonce);
  const buyerId = await escrow.deriveOrderId(buyer.address, buyerNonce);
  const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
  const native = ethers.ZeroAddress;
  const sellerLimit = 2n * E18;
  const buyerLimit = 3n * E18;
  const buyerQuote = (baseQty * buyerLimit) / E18;

  await escrow.connect(seller).openOrder(
    sellerNonce, 1, base.target, native, baseQty, 0, sellerLimit, expiresAt,
  );
  await escrow.connect(buyer).openOrder(
    buyerNonce, 0, base.target, native, baseQty, buyerQuote, buyerLimit, expiresAt,
    { value: buyerQuote },
  );
  return { expiresAt, buyerQuote, sellerId, buyerId };
}

describe("OrahDEXOrderbookEscrow", function () {
  it("lets only an authorised relayer settle, sending assets only to the order makers", async function () {
    const ctx = await setup();
    const { seller, buyer, stranger, relayer, feeRecipient, base, escrow } = ctx;
    const settlementId = id("fill-1");
    const { buyerQuote, sellerId, buyerId } = await openA8EthPair({
      ...ctx, sellerId: id("seller-order"), buyerId: id("buyer-order"),
    });
    const grossQuote = 22n * E18;
    const fee = (grossQuote * 10n) / 10_000n;
    const sellerEthBefore = await ethers.provider.getBalance(seller.address);
    const feeEthBefore = await ethers.provider.getBalance(feeRecipient.address);

    await assert.rejects(
      () => escrow.connect(stranger).settle(settlementId, buyerId, sellerId, scale(10), grossQuote),
    );
    await assert.rejects(
      () => escrow.connect(buyer).settle(settlementId, buyerId, sellerId, scale(10), grossQuote),
    );
    await escrow.connect(relayer).settle(settlementId, buyerId, sellerId, scale(10), grossQuote);

    assert.equal(await base.balanceOf(buyer.address), scale(10));
    assert.equal(await base.balanceOf(escrow.target), 0n);
    assert.equal(await ethers.provider.getBalance(escrow.target), 0n);
    assert.equal(await ethers.provider.getBalance(seller.address), sellerEthBefore + grossQuote - fee);
    assert.equal(await ethers.provider.getBalance(feeRecipient.address), feeEthBefore + fee);
    assert.equal(await escrow.orders(buyerId).then((o) => o.active), false);
    assert.equal(await escrow.orders(sellerId).then((o) => o.active), false);
    assert.equal(buyerQuote, 30n * E18);
    // Identical retry by an authorised relayer is idempotent; the same ID
    // bound to different parameters, or retried by a stranger, reverts.
    await escrow.connect(relayer).settle(settlementId, buyerId, sellerId, scale(10), grossQuote);
    assert.equal(await base.balanceOf(buyer.address), scale(10));
    assert.equal(await escrow.settledFills(settlementId), true);
    await assert.rejects(
      () => escrow.connect(relayer).settle(settlementId, buyerId, sellerId, scale(9), grossQuote),
    );
    await assert.rejects(
      () => escrow.connect(stranger).settle(settlementId, buyerId, sellerId, scale(10), grossQuote),
    );
  });

  it("rejects an out-of-limit fill without changing either escrow", async function () {
    const ctx = await setup();
    const { relayer, base, escrow } = ctx;
    const { sellerId, buyerId } = await openA8EthPair({
      ...ctx, sellerId: id("seller-price-order"), buyerId: id("buyer-price-order"),
    });

    await assert.rejects(
      () => escrow.connect(relayer).settle(id("bad-fill"), buyerId, sellerId, scale(10), 19n * E18),
    );
    assert.equal(await base.balanceOf(escrow.target), scale(10));
    assert.equal(await ethers.provider.getBalance(escrow.target), 30n * E18);
    assert.equal(await escrow.orders(buyerId).then((o) => o.active), true);
    assert.equal(await escrow.orders(sellerId).then((o) => o.active), true);
  });

  it("supports partial fills and returns only the remaining collateral on cancel", async function () {
    const ctx = await setup();
    const { seller, buyer, stranger, relayer, base, escrow } = ctx;
    const { sellerId, buyerId } = await openA8EthPair({
      ...ctx, sellerId: id("seller-partial-order"), buyerId: id("buyer-partial-order"),
    });
    const grossQuote = 9n * E18;

    await escrow.connect(relayer).settle(id("partial-fill"), buyerId, sellerId, scale(4), grossQuote);
    assert.equal(await base.balanceOf(buyer.address), scale(4));
    assert.equal(await base.balanceOf(escrow.target), scale(6));
    assert.equal(await ethers.provider.getBalance(escrow.target), 21n * E18);

    await assert.rejects(() => escrow.connect(stranger).cancel(sellerId));
    await escrow.connect(seller).cancel(sellerId);
    await escrow.connect(buyer).cancel(buyerId);

    assert.equal(await base.balanceOf(seller.address), scale(16));
    assert.equal(await base.balanceOf(escrow.target), 0n);
    assert.equal(await ethers.provider.getBalance(escrow.target), 0n);
  });

  it("rejects cross-pair orders", async function () {
    const { seller, buyer, relayer, base, escrow } = await setup();
    const other = await (await ethers.getContractFactory("TestToken")).deploy();
    const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    const sellerNonce = id("seller-other-pair");
    const buyerNonce = id("buyer-other-pair");
    const sellerId = await escrow.deriveOrderId(seller.address, sellerNonce);
    const buyerId = await escrow.deriveOrderId(buyer.address, buyerNonce);
    await base.connect(seller).approve(escrow.target, scale(10));
    await escrow.connect(seller).openOrder(
      sellerNonce, 1, base.target, ethers.ZeroAddress, scale(10), 0, 2n * E18, expiresAt,
    );
    await escrow.connect(buyer).openOrder(
      buyerNonce, 0, other.target, ethers.ZeroAddress, scale(10), scale(30), 3n * E18, expiresAt,
      { value: scale(30) },
    );
    await assert.rejects(
      () => escrow.connect(relayer).settle(id("cross-pair"), buyerId, sellerId, scale(1), 3n * E18),
    );
  });

  it("rejects a maker matching their own buy and sell orders", async function () {
    const { seller, relayer, base, escrow } = await setup();
    const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    const baseAmount = scale(10);
    const quoteAmount = scale(30);
    const sellNonce = id("self-sell");
    const buyNonce = id("self-buy");
    const sellId = await escrow.deriveOrderId(seller.address, sellNonce);
    const buyId = await escrow.deriveOrderId(seller.address, buyNonce);

    await escrow.connect(seller).openOrder(
      sellNonce, 1, base.target, ethers.ZeroAddress, baseAmount, 0, 2n * E18, expiresAt,
    );
    await escrow.connect(seller).openOrder(
      buyNonce, 0, base.target, ethers.ZeroAddress, baseAmount, quoteAmount, 3n * E18, expiresAt,
      { value: quoteAmount },
    );

    await assert.rejects(
      () => escrow.connect(relayer).settle(id("self-fill"), buyId, sellId, baseAmount, 22n * E18),
    );
    assert.equal(await escrow.orders(buyId).then((order) => order.active), true);
    assert.equal(await escrow.orders(sellId).then((order) => order.active), true);
    assert.equal(await base.balanceOf(escrow.target), baseAmount);
    assert.equal(await ethers.provider.getBalance(escrow.target), quoteAmount);
  });

  it("rotates and revokes relayers with immediate effect, owner only", async function () {
    const ctx = await setup();
    const { deployer, stranger, relayer, relayer2, escrow } = ctx;
    const { sellerId, buyerId } = await openA8EthPair({
      ...ctx, sellerId: id("rotate-sell"), buyerId: id("rotate-buy"),
    });
    assert.equal(await escrow.owner(), deployer.address);
    assert.equal(await escrow.isRelayer(relayer.address), true);
    await assert.rejects(() => escrow.connect(stranger).setRelayer(stranger.address, true));
    await assert.rejects(() => escrow.setRelayer(ethers.ZeroAddress, true));

    await escrow.setRelayer(relayer.address, false);
    await escrow.setRelayer(relayer2.address, true);
    await assert.rejects(
      () => escrow.connect(relayer).settle(id("rotate-fill"), buyerId, sellerId, scale(10), 22n * E18),
    );
    await escrow.connect(relayer2).settle(id("rotate-fill"), buyerId, sellerId, scale(10), 22n * E18);
    assert.equal(await escrow.settledFills(id("rotate-fill")), true);
  });

  it("pause blocks opening and settlement but never maker cancellation", async function () {
    const ctx = await setup();
    const { seller, buyer, stranger, relayer, base, escrow } = ctx;
    const { sellerId, buyerId } = await openA8EthPair({
      ...ctx, sellerId: id("pause-sell"), buyerId: id("pause-buy"),
    });
    await assert.rejects(() => escrow.connect(stranger).pause());
    await escrow.pause();
    assert.equal(await escrow.paused(), true);
    await assert.rejects(
      () => escrow.connect(relayer).settle(id("pause-fill"), buyerId, sellerId, scale(10), 22n * E18),
    );
    const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    await assert.rejects(() => escrow.connect(seller).openOrder(
      id("pause-new"), 1, base.target, ethers.ZeroAddress, scale(1), 0, 2n * E18, expiresAt,
    ));
    // Maker exits still work while paused.
    await escrow.connect(seller).cancel(sellerId);
    await escrow.connect(buyer).cancel(buyerId);
    assert.equal(await base.balanceOf(escrow.target), 0n);
    assert.equal(await ethers.provider.getBalance(escrow.target), 0n);
    await escrow.unpause();
    assert.equal(await escrow.paused(), false);
  });

  it("binds order IDs to the maker so the same nonce cannot be squatted", async function () {
    const { seller, buyer, base, escrow } = await setup();
    const nonce = id("shared-nonce");
    const sellerId = await escrow.deriveOrderId(seller.address, nonce);
    const buyerId = await escrow.deriveOrderId(buyer.address, nonce);
    assert.notEqual(sellerId, buyerId);
    const expiresAt = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);
    await base.mint(buyer.address, scale(10));
    await base.connect(buyer).approve(escrow.target, scale(10));
    await escrow.connect(seller).openOrder(
      nonce, 1, base.target, ethers.ZeroAddress, scale(10), 0, 2n * E18, expiresAt,
    );
    // Same nonce, different maker: a distinct order, not a collision.
    await escrow.connect(buyer).openOrder(
      nonce, 1, base.target, ethers.ZeroAddress, scale(10), 0, 2n * E18, expiresAt,
    );
    assert.equal((await escrow.orders(sellerId)).maker, seller.address);
    assert.equal((await escrow.orders(buyerId)).maker, buyer.address);
    // Same maker reusing the nonce still collides.
    await assert.rejects(() => escrow.connect(seller).openOrder(
      nonce, 1, base.target, ethers.ZeroAddress, scale(1), 0, 2n * E18, expiresAt,
    ));
  });

  it("transfers ownership in two steps", async function () {
    const { deployer, stranger, relayer, escrow } = await setup();
    await assert.rejects(() => escrow.transferOwnership(ethers.ZeroAddress));
    await escrow.transferOwnership(stranger.address);
    assert.equal(await escrow.owner(), deployer.address);
    await assert.rejects(() => escrow.connect(relayer).acceptOwnership());
    await escrow.connect(stranger).acceptOwnership();
    assert.equal(await escrow.owner(), stranger.address);
    await assert.rejects(() => escrow.pause());
    await escrow.connect(stranger).pause();
    assert.equal(await escrow.paused(), true);
  });
});
