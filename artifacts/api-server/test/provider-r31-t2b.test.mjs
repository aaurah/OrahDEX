// R31 T2b B1/B2/B3: sender/time/uniqueness, funded echo unproven,
// non-EVM never terminal-closes. Gates OFF; no provider called.
import test from "node:test";
import assert from "node:assert/strict";
import { getProviderSwapStatus, createMemoryProviderSwapStore }
  from "../src/lib/providerSwapExecution.mjs";
import { evaluateEvmTransferEvidence, decimalToRawCeil, ERC20_TRANSFER_TOPIC }
  from "../src/lib/providerStatusEvidence.mjs";
import { intentToJournalRow, journalRowToIntent }
  from "../src/lib/providerSwapJournal.mjs";

const RECIP="0x1111111111111111111111111111111111111111";
const REFUND="0x2222222222222222222222222222222222222222";
const OWNER="0x3333333333333333333333333333333333333333";
const PROVIDER="0x9999999999999999999999999999999999999999";
const PAY_TX="0x"+"a".repeat(64);
const intent={venue:"simpleswap",coinFrom:"ETH",networkFrom:"ETH",coinTo:"USDT",
 networkTo:"ERC20",amount:0.01,minReceived:29,recipient:RECIP,refundAddress:REFUND};
const payout={status:"finished",providerId:"ss-1",txTo:PAY_TX,payoutAmount:29.5,recipient:RECIP};
async function storeWith(key,over={}){
 const store=createMemoryProviderSwapStore();
 await store.put({idempotencyKey:`${OWNER}:${key}`,ownerWallet:OWNER,state:"created",
  providerId:"ss-1",depositAddress:PROVIDER,quoteExpiresAt:Date.now()+60000,
  createdAt:Date.now(),...intent,...over});
 return store;
}
const status=(store,key,live=payout,verify=async()=>({ok:true}))=>
 getProviderSwapStatus({store,provider:{async status(){return live;}},
  idempotencyKey:key,providerId:"ss-1",ownerWallet:OWNER,verifyEvmTransfer:verify});

test("B1 evaluator: self-dealing sender and pre-intent tx rejected",()=>{
 const base={txHash:PAY_TX,latestBlockNumber:105n,recipient:RECIP,tokenAddress:null,
  minAmountRaw:decimalToRawCeil(0.01,18),forbiddenSenders:[RECIP,OWNER],
  notBeforeMs:1_700_000_000_000,blockTimestamp:1_700_000_600n,nowMs:1_700_001_000_000};
 const receipt={transactionHash:PAY_TX,status:"success",blockNumber:100n,logs:[]};
 assert.equal(evaluateEvmTransferEvidence({...base,receipt,
  tx:{hash:PAY_TX,to:RECIP,value:10n**16n,from:PROVIDER}}).ok,true);
 assert.equal(evaluateEvmTransferEvidence({...base,receipt,
  tx:{hash:PAY_TX,to:RECIP,value:10n**16n,from:OWNER}}).reason,
  "onchain_sender_self_dealing");
 assert.equal(evaluateEvmTransferEvidence({...base,receipt,
  tx:{hash:PAY_TX,to:RECIP,value:10n**16n}}).reason,"onchain_sender_unknown");
 assert.equal(evaluateEvmTransferEvidence({...base,receipt,blockTimestamp:1_600_000_000n,
  tx:{hash:PAY_TX,to:RECIP,value:10n**16n,from:PROVIDER}}).reason,
  "onchain_tx_predates_intent");
 assert.equal(evaluateEvmTransferEvidence({...base,receipt,blockTimestamp:null,
  tx:{hash:PAY_TX,to:RECIP,value:10n**16n,from:PROVIDER}}).reason,
  "onchain_block_time_unknown");
});

test("B1 evaluator: ERC20 self log excluded, provider log counts",()=>{
 const USDT="0xdAC17F958D2ee523a2206206994597C13D831ec7";
 const log=(from,amt)=>({address:USDT,topics:[ERC20_TRANSFER_TOPIC,
  "0x"+"0".repeat(24)+from.slice(2),"0x"+"0".repeat(24)+RECIP.slice(2)],
  data:"0x"+amt.toString(16).padStart(64,"0")});
 const base={txHash:PAY_TX,latestBlockNumber:105n,recipient:RECIP,tokenAddress:USDT,
  minAmountRaw:decimalToRawCeil(29,6),forbiddenSenders:[RECIP,OWNER]};
 const receipt=(logs)=>({transactionHash:PAY_TX,status:"success",blockNumber:100n,logs});
 const tx={hash:PAY_TX,to:USDT,value:0n,from:PROVIDER};
 assert.equal(evaluateEvmTransferEvidence({...base,tx,
  receipt:receipt([log(OWNER,29_500_000n)])}).reason,"onchain_transfer_log_missing");
 assert.equal(evaluateEvmTransferEvidence({...base,tx,
  receipt:receipt([log(OWNER,20_000_000n),log(PROVIDER,29_500_000n)])}).ok,true);
});

test("B1 uniqueness: same tx cannot close second intent or refund leg",async()=>{
 const store=await storeWith("one");
 assert.equal((await status(store,"one")).intent.state,"terminal_settled");
 await store.put({idempotencyKey:`${OWNER}:two`,ownerWallet:OWNER,state:"created",
  providerId:"ss-1",depositAddress:PROVIDER,createdAt:Date.now(),...intent});
 const second=await status(store,"two");
 assert.equal(second.intent.state,"created");
 assert.equal(second.payoutReason,"settlement_tx_already_claimed");
 assert.equal(second.exposureOpen,true);
});

test("B1 uniqueness unverified store fails closed",async()=>{
 const inner=await storeWith("x");
 const store={get:(k)=>inner.get(k),update:(k,p,e)=>inner.update(k,p,e)};
 const r=await status(store,"x");
 assert.equal(r.intent.state,"created");
 assert.equal(r.payoutReason,"settlement_tx_uniqueness_unverified");
});

test("B2 journal persists verified funded + maxRefundFee",()=>{
 const row=intentToJournalRow({...intent,idempotencyKey:"k",fingerprint:"f",
  state:"created",fundedAmount:0.02,maxRefundFee:0.001});
 assert.equal(row.fundedAmount,"0.02"); assert.equal(row.maxRefundFee,"0.001");
 const back=journalRowToIntent(row);
 assert.equal(back.fundedAmount,0.02); assert.equal(back.maxRefundFee,0.001);
});

test("B1 concurrent two intents same tx: exactly one closes",async()=>{
 const store=await storeWith("c1");
 await store.put({idempotencyKey:`${OWNER}:c2`,ownerWallet:OWNER,state:"created",
  providerId:"ss-1",depositAddress:PROVIDER,createdAt:Date.now(),...intent});
 const slow=async()=>{await new Promise(r=>setTimeout(r,10));return{ok:true};};
 const [a,b]=await Promise.all([status(store,"c1",payout,slow),status(store,"c2",payout,slow)]);
 const states=[a.intent.state,b.intent.state].sort();
 assert.deepEqual(states,["created","terminal_settled"]);
 const loser=a.intent.state==="created"?a:b;
 assert.equal(loser.payoutReason,"settlement_tx_already_claimed");
 assert.equal(loser.payoutVerified,false);
});
