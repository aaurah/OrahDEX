import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { spotPilotDecision, evaluateOrderLimits } from "../src/lib/spotTradingFlags.mjs";

const wallet = "0x" + "1".repeat(40);
const approved = {
  TRADING_ENABLED: "true", TRADING_KILL_SWITCH: "false",
  EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true",
  SPOT_MAX_ORDER_NOTIONAL: "50", SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH",
  SPOT_TRADING_USER_ALLOWLIST: wallet,
};
test("spot pilot requires explicit approval, finite cap, both allowlists and no ledger flags", () => {
  assert.equal(spotPilotDecision(approved).allowed, true);
  for (const env of [{}, ...[
    { TRADING_ENABLED: "false" }, { TRADING_KILL_SWITCH: "true" },
    { TRADING_KILL_SWITCH: "1" }, { TRADING_KILL_SWITCH: undefined },
    { EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: undefined },
    { SPOT_MAX_ORDER_NOTIONAL: "0" }, { SPOT_MAX_ORDER_NOTIONAL: undefined },
    { SPOT_MAX_ORDER_NOTIONAL: "   " }, { SPOT_MAX_ORDER_NOTIONAL: "invalid" }, { SPOT_TRADING_PAIR_ALLOWLIST: "" },
    { SPOT_TRADING_USER_ALLOWLIST: "" }, { DEPOSIT_CREDITING_ENABLED: "true" },
    { WITHDRAWALS_ENABLED: "true" },
  ].map(override => ({...approved, ...override}))]) assert.equal(spotPilotDecision(env).allowed, false);
  assert.equal(evaluateOrderLimits({symbol:"A8/ETH",walletAddress:wallet,quantity:"51",price:"1"},approved).allowed,false);
  assert.equal(evaluateOrderLimits({symbol:"A8/ETH",walletAddress:"other",quantity:"1",price:"1"},approved).allowed,false);
});
const read = p => readFile(new URL(p, import.meta.url), "utf8");
test("non-spot handler guards execute before legacy financial code", async () => {
  const routes = {
    creatorCoins:["/social/creators/:address/trade","/social/creators/:address"],
    options:["/options/contracts","/options/order","/options/exercise/:positionId","/options/cancel/:orderId"],
    prediction:["/prediction/bet","/prediction/claim","/prediction/rounds/:symbol"],
    copyTrading:["/copy/vaults","/copy/vaults/:id/deposit","/copy/vaults/:id/withdraw","/copy/vaults/:id/trade","/copy/vaults/:id/sync-price"],
    liquidity:["/liquidity","/liquidity/:positionId"], nft:["/nft/listings","/nft/bids","/nft/listings/:id/buy","/nft/bids/:id/accept"],
    socialNft:["/social/posts/:id/mint"], trade:["/trade/exchange/mint","/trade/exchange/burn"],
    withdrawals:["/admin/balance-adjust"], admin:["/mint-burn","/ledger-adjust","/ledger-wipe-all","/seeded-pool/reclaim","/bot-profit/withdraw"],
  };
  for (const [file, paths] of Object.entries(routes)) {
    const source = await read("../src/routes/" + file + ".ts");
    for (const path of paths) {
      const line = source.split("\n").findIndex(l => ["post","delete","get"].some(method => l.includes('router.'+method+'("'+path+'"')) && l.includes("=> {") && source.split("\n")[source.split("\n").indexOf(l)+1]?.includes("Hard stop"));
      assert.ok(line >= 0, file + " " + path);
      const guard = source.split("\n")[line + 2].trim().replace("true as boolean","true");
      let status, data;
      const res={status(n){status=n;return this},json(v){data=v;return this}};
      new Function("res",guard)(res);
      assert.equal(status,503);assert.equal(data.code,"SPOT_ONLY_PRODUCT_DISABLED");
    }
  }
});
test("preflight and fill apply pilot gates and escrow proof, including maker limits", async () => {
  const orders = await read("../src/routes/orders.ts");
  assert.match(orders,/spotPilotDecision\(process\.env\)/);
  assert.match(orders,/SPOT_ESCROW_ONLY/);
  assert.match(orders,/verifyEvmOrderLock\(/);
  assert.match(orders,/if \(!incomingOrderbookFunding\)/);
  assert.match(orders,/walletAddress: match\.walletAddress, quantity: match\.quantity/);
  assert.match(orders,/router\.post\("\/orders\/spot-pilot-preflight"/);
  const escrow = await read("../src/lib/evmOrderbookEscrow.ts");
  assert.match(escrow,/spotPilotDecision\(process\.env\).*before broadcast preparation/);
  assert.match(escrow,/waitForTransactionReceipt/);
});
test("mobile mint hard stops before wallet payment and both spot clients preflight before lock", async () => {
  const mobile = await read("../../bsv-dex/src/pages/mobile/MobileNFT.tsx");
  assert.ok(mobile.indexOf("if (!NFT_PAID_ACTIONS_AVAILABLE)") < mobile.indexOf("await sendEvmTransfer"));
  const policy = await read("../../bsv-dex/src/lib/nftPaidActionSafety.ts");
  assert.match(policy, /NFT_PAID_ACTIONS_AVAILABLE = false/);
  for (const path of ["../../bsv-dex/src/pages/mobile/MobileTrade.tsx","../../bsv-dex/src/components/trading/OrderForm.tsx"]) {
    const source = await read(path);
    assert.ok(source.indexOf("/orders/spot-pilot-preflight") >= 0);
    assert.ok(source.indexOf("/orders/spot-pilot-preflight") < source.indexOf("await lockOrderbookOrder"));
  }
});
