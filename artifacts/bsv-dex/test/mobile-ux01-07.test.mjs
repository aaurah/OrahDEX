import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { canSubmitOrder, submitBlockReason, balanceReadState, shouldShowForegroundAlert, CROSS_CHAIN_ADDRESS_NOTICE, ORDER_REVIEW_NOTICE, EXCHANGE_READ_ONLY_NOTICE } from "../src/lib/mobileTradeUx.mjs";
const base={address:"0x1",amount:1,isSubmitting:false,side:"buy",sellGasReady:true,walletOrderbookAvailable:true};
test("UX01 shared predicate blocks every entry state",()=>{
 assert.equal(canSubmitOrder(base),true);
 for(const patch of [{address:null},{amount:0},{isSubmitting:true},{externalUnavailable:true},{pairNetworkBlocked:true},{balanceUnavailable:true},{side:"sell",sellGasReady:false}]) assert.equal(canSubmitOrder({...base,...patch}),false,JSON.stringify(patch));
 assert.match(submitBlockReason({...base,balanceUnavailable:true}),/does not mean your balance is zero/);
});
test("UX02/03/05 truthful copy",()=>{
 assert.match(CROSS_CHAIN_ADDRESS_NOTICE,/not yet been verified/); assert.doesNotMatch(CROSS_CHAIN_ADDRESS_NOTICE,/confirmed/);
 assert.match(ORDER_REVIEW_NOTICE,/separate signature, token approval and escrow/);
 assert.match(EXCHANGE_READ_ONLY_NOTICE,/Connecting a wallet does not enable trading/);
});
test("UX06 failed balance is unavailable not zero",()=>{
 assert.deepEqual(balanceReadState({ok:true,available:0}),{status:"verified",available:0});
 assert.deepEqual(balanceReadState({ok:false,available:0}),{status:"unavailable",available:null});
 assert.deepEqual(balanceReadState(null),{status:"unavailable",available:null});
 assert.deepEqual(balanceReadState({ok:true,available:NaN}),{status:"unavailable",available:null});
});
test("UX04 foreground alert only visible not dnd/muted",()=>{
 assert.equal(shouldShowForegroundAlert({visibilityState:"visible",dndActive:false,muted:false}),true);
 assert.equal(shouldShowForegroundAlert({visibilityState:"hidden",dndActive:false,muted:false}),false);
 assert.equal(shouldShowForegroundAlert({visibilityState:"visible",dndActive:true,muted:false}),false);
 assert.equal(shouldShowForegroundAlert({visibilityState:"visible",dndActive:false,muted:true}),false);
});
test("wiring sticky/sheet/exchange/foreground",async()=>{
 const mobile=await readFile(new URL("../src/pages/mobile/MobileTrade.tsx",import.meta.url),"utf8");
 const exchange=await readFile(new URL("../src/pages/Exchange.tsx",import.meta.url),"utf8");
 const store=await readFile(new URL("../src/store/useNotificationStore.ts",import.meta.url),"utf8");
 assert.match(mobile,/data-testid="mobile-order-submit"[\s\S]*?disabled=\{!canSubmit\}/);
 assert.match(mobile,/data-testid="action-buy"[\s\S]*?!canSubmit/);
 assert.match(mobile,/data-testid="action-sell"[\s\S]*?!canSubmit/);
 assert.doesNotMatch(mobile,/Address confirmed/);
 assert.match(exchange,/Connect wallet \(read-only\)/);
 assert.match(store,/shouldShowForegroundAlert[\s\S]*?toast\(/);
});
