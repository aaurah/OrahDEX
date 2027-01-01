import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { spotPilotDecision, evaluateOrderLimits, escrowPilotAdmission } from "../src/lib/spotTradingFlags.mjs";

const wallet = "0x" + "1".repeat(40);
const wallet2 = "0x" + "2".repeat(40);
// R30 T1 code-pinned envelope scale, independent relayer.
const approved = {
  TRADING_ENABLED: "true", TRADING_KILL_SWITCH: "false",
  EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: "true",
  SPOT_MAX_ORDER_NOTIONAL: "0.01", SPOT_MAX_WALLET_AGGREGATE_NOTIONAL: "0.05",
  SPOT_MAX_SYSTEM_AGGREGATE_NOTIONAL: "0.05", SPOT_TRADING_PAIR_ALLOWLIST: "A8/ETH",
  SPOT_TRADING_USER_ALLOWLIST: `${wallet},${wallet2}`,
};
const pilotOptions = { relayerAddresses: ["0x" + "9".repeat(40)] };
test("spot pilot requires explicit approval, finite cap, both allowlists and no ledger flags", () => {
  assert.equal(spotPilotDecision(approved, pilotOptions).allowed, true);
  for (const env of [{}, ...[
    { TRADING_ENABLED: "false" }, { TRADING_KILL_SWITCH: "true" },
    { TRADING_KILL_SWITCH: "1" }, { TRADING_KILL_SWITCH: undefined },
    { EVM_ORDERBOOK_MAINNET_SETTLEMENTS_APPROVED: undefined },
    { SPOT_MAX_ORDER_NOTIONAL: "0" }, { SPOT_MAX_ORDER_NOTIONAL: undefined },
    { SPOT_MAX_ORDER_NOTIONAL: "   " }, { SPOT_MAX_ORDER_NOTIONAL: "invalid" }, { SPOT_TRADING_PAIR_ALLOWLIST: "" },
    { SPOT_TRADING_USER_ALLOWLIST: "" }, { DEPOSIT_CREDITING_ENABLED: "true" },
    { WITHDRAWALS_ENABLED: "true" },
  ].map(override => ({...approved, ...override}))]) assert.equal(spotPilotDecision(env, pilotOptions).allowed, false);
  assert.equal(evaluateOrderLimits({symbol:"A8/ETH",walletAddress:wallet,quantity:"2000",price:"0.00001"},approved,pilotOptions).allowed,false);
  assert.equal(evaluateOrderLimits({symbol:"A8/ETH",walletAddress:"other",quantity:"1",price:"0.00001"},approved,pilotOptions).allowed,false);
});
test("escrow pilot admission requires EVM limit order on chain 1 with lock hash", () => {
  const ok = { walletSourceClaim: "external", isEvmAddress: true, orderType: "limit", chainId: 1, hasLockTxHash: true };
  assert.equal(escrowPilotAdmission(ok).allowed, true);
  for (const bad of [{walletSourceClaim:"orah"},{isEvmAddress:false},{orderType:"market"},{chainId:56},{hasLockTxHash:false}])
    assert.equal(escrowPilotAdmission({...ok,...bad}).allowed, false);
});
const read = p => readFile(new URL(p, import.meta.url), "utf8");
test("non-spot handler guards execute before legacy financial code", async () => {
  // Fold policy: PR #96 hard-disable codes and PR #97 privileged-ledger
  // policy are preserved where they already cover a route; PR #95 generic
  // hard stops cover the remaining non-spot mutations. Verified exits
  // (liquidity removal, options cancel) stay reachable.
  const hardStop = {
    creatorCoins:[["delete","/social/creators/:address"]],
    prediction:[["get","/prediction/rounds/:symbol"]],
    copyTrading:["/copy/vaults"],
    nft:["/nft/listings","/nft/bids"],
    admin:["/bot-profit/withdraw"],
  };
  // Re-audit 16 N3: buy/accept/social-mint are recovery-first, not
  // head-hard-stopped — signed recorded-result retrieval (read-only)
  // must run ahead of the stop, and every non-matching (new) action
  // still refuses 503 inside the handler. Behaviour is covered by
  // nft-idempotent-recovery-n3.test.mjs; here we pin the ordering:
  // auth -> idempotent result -> 503 refusal, no head hard stop.
  const recoveryFirst = {
    nft:["/nft/listings/:id/buy","/nft/bids/:id/accept"],
    socialNft:["/social/posts/:id/mint"],
  };
  const unverified = {
    creatorCoins:["/social/creators/:address/trade"],
    options:["/options/order","/options/exercise/:positionId"],
    prediction:["/prediction/bet","/prediction/claim"],
    copyTrading:["/copy/vaults/:id/deposit","/copy/vaults/:id/withdraw","/copy/vaults/:id/trade","/copy/vaults/:id/sync-price"],
    liquidity:[["post","/liquidity"]],
  };
  const privileged = {
    trade:["/trade/exchange/mint","/trade/exchange/burn"],
    withdrawals:["/admin/balance-adjust"],
    admin:["/mint-burn","/ledger-adjust",["delete","/ledger-wipe-all"],"/seeded-pool/reclaim"],
  };
  const handlerHead = async (file, entry) => {
    const [method, path] = Array.isArray(entry) ? entry : ["post", entry];
    const lines = (await read("../src/routes/" + file + ".ts")).split("\n");
    const line = lines.findIndex(l => [method].some(m => l.includes('router.'+m+'("'+path+'"')));
    assert.ok(line >= 0, file + " " + path);
    return lines.slice(line, line + 6).join("\n");
  };
  for (const [file, paths] of Object.entries(hardStop))
    for (const path of paths) assert.match(await handlerHead(file, path), /SPOT_ONLY_PRODUCT_DISABLED/, file + " " + path);
  for (const [file, paths] of Object.entries(unverified))
    for (const path of paths) assert.match(await handlerHead(file, path), /rejectUnverifiedMoneyPath/, file + " " + path);
  for (const [file, paths] of Object.entries(privileged))
    for (const path of paths) assert.match(await handlerHead(file, path), /requirePrivilegedLedgerPolicy/, file + " " + path);
  for (const [file, paths] of Object.entries(recoveryFirst)) {
    const src = await read("../src/routes/" + file + ".ts");
    for (const path of paths) {
      assert.doesNotMatch(await handlerHead(file, path), /SPOT_ONLY_PRODUCT_DISABLED/, file + " " + path);
      const handler = src.slice(src.indexOf('router.post("' + path + '"'));
      const auth = handler.indexOf("requireSocialMutationAuth");
      const idempotent = handler.indexOf("idempotent: true");
      const refusalMatch = handler.slice(idempotent).search(/PAID_NFT_DISABLED|sendPaidDisabled\(res,/);
      const refusal = refusalMatch < 0 ? -1 : idempotent + refusalMatch;
      assert.ok(auth >= 0 && auth < idempotent, file + " " + path + " auth before recovery");
      assert.ok(idempotent >= 0 && refusal > idempotent, file + " " + path + " recovery before 503 refusal");
    }
  }
  // Preserved verified exits: no hard stop / unverified guard at handler head.
  for (const [file, path] of [["liquidity",["delete","/liquidity/:positionId"]],["options","/options/cancel/:orderId"]]) {
    const head = await handlerHead(file, path);
    assert.doesNotMatch(head, /SPOT_ONLY_PRODUCT_DISABLED|rejectUnverifiedMoneyPath/, file + " " + path);
  }
});
test("preflight and fill apply pilot gates and escrow proof, including maker limits", async () => {
  const orders = await read("../src/routes/orders.ts");
  assert.match(orders,/spotPilotDecision\(process\.env, pilotOptions\(\)\)/);
  assert.match(orders,/SPOT_ESCROW_ONLY/);
  assert.match(orders,/verifyEvmOrderLock\(/);
  assert.match(orders,/if \(!incomingOrderbookFunding\)/);
  assert.match(orders,/walletAddress: match\.walletAddress, quantity: match\.quantity/);
  assert.match(orders,/router\.post\("\/orders\/spot-pilot-preflight"/);
  const escrow = await read("../src/lib/evmOrderbookEscrow.ts");
  assert.match(escrow,/broadcastAfterProof/);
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
