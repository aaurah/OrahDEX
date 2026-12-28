import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { encodeExactApprovalData, calculateMinimumOut } from "../src/lib/evmTransactionSafety.ts";

const spender = "0x1111111111111111111111111111111111111111";
const UINT256_MAX = (1n << 256n) - 1n;

test("ERC-20 approval calldata encodes the exact requested amount", () => {
  const amount = 123456789n;
  const data = encodeExactApprovalData(spender, amount);
  assert.equal(data.slice(0, 10), "0x095ea7b3");
  assert.equal(data.slice(10, 74), spender.slice(2).toLowerCase().padStart(64, "0"));
  assert.equal(BigInt(`0x${data.slice(74)}`), amount);
});

test("ERC-20 approval encoding rejects zero, negative, overflow, and unlimited values", () => {
  for (const amount of [0n, -1n, UINT256_MAX, UINT256_MAX + 1n]) {
    assert.throws(() => encodeExactApprovalData(spender, amount));
  }
  assert.throws(() => encodeExactApprovalData("not-an-address", 1n));
});

test("swap minimum output is positive and includes the selected slippage bound", () => {
  assert.equal(calculateMinimumOut(100_000n, 50), 99_500n);
  assert.equal(calculateMinimumOut(100_000n, 0), 100_000n);
  assert.throws(() => calculateMinimumOut(0n, 50), /positive output quote/);
  assert.throws(() => calculateMinimumOut(100n, 10_000), /Slippage/);
});

test("all configured liquidity approvals are exact and the dead max-approval flow is removed", async () => {
  const [liquidity, trade] = await Promise.all([
    readFile(new URL("../src/lib/onChainLiquidity.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/lib/dex-trade.ts", import.meta.url), "utf8"),
  ]);
  assert.equal((liquidity.match(/encodeExactApprovalData\(router,/g) ?? []).length, 4);
  assert.doesNotMatch(liquidity, /"f"\.repeat\(64\)/);
  assert.doesNotMatch(trade, /maxApproval|runEvmFlow|quoted\s*\?\?\s*0n/);
  assert.match(trade, /calculateMinimumOut\(amountOutMin,\s*slippageBps\)/);
});

test("remaining EVM approval helpers encode their caller-supplied exact amounts", async () => {
  const [reown, htlc, escrow] = await Promise.all([
    readFile(new URL("../src/lib/reown.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/hooks/useEvmHtlcSession.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/lib/escrow.ts", import.meta.url), "utf8"),
  ]);
  assert.match(reown, /amountHex\.replace\("0x",""\)\.padStart\(64,"0"\)/);
  assert.match(htlc, /BigInt\(amount\)\.toString\(16\)\.padStart\(64,\s*"0"\)/);
  assert.match(escrow, /args:\s*\[spenderAddress as `0x\$\{string\}`,\s*rawAmount\]/);
  for (const sibling of [reown, htlc, escrow]) {
    assert.doesNotMatch(sibling, /maxApproval|f{64}|2n\s*\*\*\s*256n/);
  }
});
