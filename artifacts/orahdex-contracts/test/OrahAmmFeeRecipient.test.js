import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ethers } = require("hardhat");

const E18 = 10n ** 18n;
const amount = (n) => BigInt(n) * E18;

async function createPool() {
  const [owner, trader, feeRecipient, alternateRecipient, stranger] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("TestToken");
  const tokenA = await Token.deploy();
  const tokenB = await Token.deploy();
  const Factory = await ethers.getContractFactory("OrahFactory");
  const factory = await Factory.deploy(owner.address, feeRecipient.address);

  await factory.createPair(tokenA.target, tokenB.target);
  const pairAddress = await factory.getPair(tokenA.target, tokenB.target);
  const pair = await ethers.getContractAt("OrahPair", pairAddress);
  const [token0Address, token1Address] = tokenA.target.toLowerCase() < tokenB.target.toLowerCase()
    ? [tokenA.target, tokenB.target]
    : [tokenB.target, tokenA.target];
  const token0 = tokenA.target === token0Address ? tokenA : tokenB;
  const token1 = tokenA.target === token1Address ? tokenA : tokenB;

  await token0.transfer(pair.target, amount(1_000));
  await token1.transfer(pair.target, amount(1_000));
  await pair.mint(owner.address);

  return { owner, trader, feeRecipient, alternateRecipient, stranger, factory, pair, token0, token1 };
}

describe("Orah AMM fee recipient", function () {
  it("transfers the existing 0.30% input fee directly to the configured recipient", async function () {
    const { trader, feeRecipient, pair, token0, token1 } = await createPool();
    const amountIn = amount(100);
    const fee = (amountIn * 3n) / 1_000n;
    const [reserve0, reserve1] = await pair.getReserves();
    const amountInWithFee = amountIn * 997n;
    const amountOut = (amountInWithFee * reserve1) / (reserve0 * 1_000n + amountInWithFee);
    const feeBefore = await token0.balanceOf(feeRecipient.address);

    await token0.transfer(trader.address, amountIn);
    await token0.connect(trader).transfer(pair.target, amountIn);
    await pair.connect(trader).swap(0, amountOut, trader.address, "0x");

    assert.equal(await token0.balanceOf(feeRecipient.address), feeBefore + fee);
    assert.equal(await token0.balanceOf(pair.target), reserve0 + amountIn - fee);
    assert.equal(await token1.balanceOf(pair.target), reserve1 - amountOut);
    assert.equal(await token1.balanceOf(trader.address), amountOut);

    const [newReserve0, newReserve1] = await pair.getReserves();
    assert.equal(newReserve0, reserve0 + amountIn - fee);
    assert.equal(newReserve1, reserve1 - amountOut);
  });

  it("keeps the router's existing 0.30% quote math valid after fee transfer", async function () {
    const { trader, pair, token0, token1 } = await createPool();
    const amountIn = amount(100);
    const [reserve0, reserve1] = await pair.getReserves();
    const amountOut = (amountIn * 997n * reserve1) / (reserve0 * 1_000n + amountIn * 997n);

    await token0.transfer(trader.address, amountIn);
    await token0.connect(trader).transfer(pair.target, amountIn);
    await assert.doesNotReject(() => pair.connect(trader).swap(0, amountOut, trader.address, "0x"));
    assert.equal(await token1.balanceOf(trader.address), amountOut);
  });

  it("pays the fee in the other input token when the swap direction is reversed", async function () {
    const { trader, feeRecipient, pair, token0, token1 } = await createPool();
    const amountIn = amount(100);
    const fee = (amountIn * 3n) / 1_000n;
    const [reserve0, reserve1] = await pair.getReserves();
    const amountInWithFee = amountIn * 997n;
    const amountOut = (amountInWithFee * reserve0) / (reserve1 * 1_000n + amountInWithFee);
    const feeBefore = await token1.balanceOf(feeRecipient.address);

    await token1.transfer(trader.address, amountIn);
    await token1.connect(trader).transfer(pair.target, amountIn);
    await pair.connect(trader).swap(amountOut, 0, trader.address, "0x");

    assert.equal(await token1.balanceOf(feeRecipient.address), feeBefore + fee);
    assert.equal(await token1.balanceOf(pair.target), reserve1 + amountIn - fee);
    assert.equal(await token0.balanceOf(pair.target), reserve0 - amountOut);
    assert.equal(await token0.balanceOf(trader.address), amountOut);
  });

  it("lets only the fee setter change the recipient and rejects zero", async function () {
    const { factory, owner, alternateRecipient, stranger } = await createPool();

    await assert.rejects(() => factory.connect(stranger).setFeeTo(alternateRecipient.address));
    await assert.rejects(() => factory.setFeeTo(ethers.ZeroAddress));
    await factory.setFeeTo(alternateRecipient.address);
    assert.equal(await factory.feeTo(), alternateRecipient.address);
  });
});
