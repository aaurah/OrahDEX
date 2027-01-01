import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const read=p=>readFile(new URL(p,import.meta.url),"utf8");
test("R28 provider execution pinned false in shared env",async()=>{
 const t=await read("../../../.replit");
 assert.match(t,/\[userenv\.shared\][\s\S]*PROVIDER_SWAP_EXECUTION_ENABLED = "false"/);
 assert.doesNotMatch(t,/PROVIDER_SWAP_EXECUTION_ENABLED = "true"/);
});
test("R28 private read siblings require wallet proof",async()=>{
 for(const f of ["advancedOrders","staking","lpStaking","liquidity","copyTrading","trade","keeper","evmSettlement"]){
  const t=await read(`../src/routes/${f}.ts`);
  assert.match(t,/(require|hasAny)WalletReadProof/,f);
 }
 const copy=await read("../src/routes/copyTrading.ts");
 assert.match(copy,/!vault \|\| !vault\.isPublic/);
 const keeper=await read("../src/routes/keeper.ts");
 assert.doesNotMatch(keeper,/lpPositionCount: lpCount/);
});
